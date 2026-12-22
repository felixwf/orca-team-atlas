"""Isolated stdin-only renderer. Emits only inert text or one PNG page."""
import base64
import ctypes as C
import io
import json
import math
import re
import resource
import struct
import sys
import zipfile
import zlib
from xml.etree import ElementTree


def check(value):
    if not value:
        raise ValueError()


def docx(data, page):
    # Only the body XML is consumed. No macros, links, embedded parts or field instructions.
    trailer = data.rfind(b'PK\x05\x06', max(0, len(data) - 65557))
    check(trailer >= 0 and trailer + 22 <= len(data))
    disk, origin, local, entries, size, offset, comment = struct.unpack_from('<4H2IH', data, trailer + 4)
    check(disk == origin == 0 and local == entries and 0 < entries <= 4096)
    check(size <= 2 * 1024 * 1024 and offset + size == trailer)
    check(trailer + 22 + comment == len(data) and data[trailer - 20:trailer - 16] != b'PK\x06\x07')
    with zipfile.ZipFile(io.BytesIO(data)) as doc:
        check(len(doc.infolist()) == entries and len(set(doc.namelist())) == entries)
        item = doc.getinfo('word/document.xml')
        check(not item.flag_bits & 1 and item.compress_type in (zipfile.ZIP_DEFLATED, zipfile.ZIP_STORED))
        check(item.file_size <= min(4194304, max(item.compress_size, 1) * 200))
        with doc.open(item) as stream:
            xml = stream.read(item.file_size + 1)
        check(len(xml) == item.file_size and b'\x00' not in xml)
        check(not re.search(rb'<!\s*(?:DOCTYPE|ENTITY)', xml, re.I))
        tree = ElementTree.fromstring(xml.decode('utf-8-sig'))
    check(sum(1 for _ in tree.iter()) <= 120000)
    body = tree.find('{*}body')
    check(body is not None)
    lines = []
    for paragraph in body.iter():
        if paragraph.tag.rsplit('}', 1)[-1] == 'p':
            pieces = []
            for part in paragraph:
                if part.tag.rsplit('}', 1)[-1] not in ('r', 'hyperlink', 'ins', 'smartTag'):
                    continue
                for node in part.iter():
                    key = node.tag.rsplit('}', 1)[-1]
                    if key == 't':
                        pieces.append(node.text or '')
                    elif key in ('br', 'cr', 'tab'):
                        pieces.append('\t' if key == 'tab' else '\n')
            lines.append(''.join(pieces))
    text = re.sub(r'[\u202a-\u202e\u2066-\u2069]', '', '\n\n'.join(lines))
    return dict(ok=True, pages=max(1, math.ceil(len(text) / 16000)),
                text=text[(page - 1) * 16000:page * 16000])


class Rect(C.Structure):
    _fields_ = [(key, C.c_double) for key in ('x', 'y', 'width', 'height')]


class Transform(C.Structure):
    _fields_ = [(key, C.c_double) for key in ('a', 'b', 'c', 'd', 'tx', 'ty')]


def png(width, height, pixels):
    def chunk(kind, raw):
        return (struct.pack('>I', len(raw)) + kind + raw
                + struct.pack('>I', zlib.crc32(kind + raw)))
    stride = width * 4
    rows = b''.join(b'\0' + pixels[offset:offset + stride]
                    for offset in range(0, stride * height, stride))
    header = struct.pack('>2I5B', width, height, 8, 6, 0, 0, 0)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
            + chunk(b'IDAT', zlib.compress(rows, 5)) + chunk(b'IEND', b''))


def pdf(data, page):
    # Render PDF content streams to a bitmap, never create an interactive PDF viewer.
    check(data.startswith(b'%PDF-') and sys.platform == 'darwin')
    cg = C.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    ptr, size = C.c_void_p, C.c_size_t

    def api(name, result, *args):
        fn = getattr(cg, name)
        fn.argtypes, fn.restype = args, result
        return fn

    provider = api('CGDataProviderCreateWithData', ptr, ptr, C.c_char_p, size, ptr)(None, data, len(data), None)
    check(provider)
    document = api('CGPDFDocumentCreateWithProvider', ptr, ptr)(provider)
    check(document and not api('CGPDFDocumentIsEncrypted', C.c_bool, ptr)(document))
    count = api('CGPDFDocumentGetNumberOfPages', size, ptr)(document)
    check(0 < count <= 10000)
    if page > count:
        return dict(ok=True, pages=count)
    sheet = api('CGPDFDocumentGetPage', ptr, ptr, size)(document, page)
    check(sheet)
    bounds = api('CGPDFPageGetBoxRect', Rect, ptr, C.c_int)(sheet, 1)
    w, h = bounds.width, bounds.height
    check(1 <= w <= 100000 and 1 <= h <= 100000)
    if api('CGPDFPageGetRotationAngle', C.c_int, ptr)(sheet) % 180:
        w, h = h, w
    colors = api('CGColorSpaceCreateDeviceRGB', ptr)()
    check(colors)
    # Each invocation processes one page, then exits. Bound both pixels and IPC.
    for limit in (1800, 1000, 540, 340):
        scale = min(5, limit / max(w, h))
        width, height = math.ceil(w * scale), math.ceil(h * scale)
        pixels = C.create_string_buffer(width * height * 4)
        C.memset(pixels, 255, len(pixels))
        context = api('CGBitmapContextCreate', ptr, ptr, size, size, size, size, ptr, C.c_uint)(
            pixels, width, height, 8, width * 4, colors, 1)
        check(context)
        transform = api('CGPDFPageGetDrawingTransform', Transform, ptr, C.c_int, Rect, C.c_int, C.c_bool)(
            sheet, 1, Rect(0, 0, width, height), 0, True)
        api('CGContextConcatCTM', None, ptr, Transform)(context, transform)
        api('CGContextDrawPDFPage', None, ptr, ptr)(context, sheet)
        api('CGContextRelease', None, ptr)(context)
        picture = png(width, height, pixels)
        if len(picture) <= 600 * 1024:
            return dict(ok=True, pages=count, png=base64.b64encode(picture).decode('ascii'))
    raise ValueError()


if __name__ == '__main__':
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        resource.setrlimit(resource.RLIMIT_CPU, (5, 6))
        number = int(sys.argv[2])
        check(1 <= number <= 10000)
        raw = sys.stdin.buffer.read(24 * 1024 * 1024 + 1)
        check(0 < len(raw) <= 24 * 1024 * 1024)
        result = {'pdf': pdf, 'docx': docx}[sys.argv[1]](raw, number)
        print(json.dumps(result, ensure_ascii=True, separators=(',', ':')))
    except Exception:
        print('{"ok":false}')
