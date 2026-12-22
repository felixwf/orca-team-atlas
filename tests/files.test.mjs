import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, realpath, writeFile, mkdir, link, symlink, rm, truncate} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {inflateSync} from 'node:zlib'
import {inspectFile, previewFile, revealFile} from '../lib/files.mjs'

async function fixture(t){
  const area=await mkdtemp(join(await realpath(tmpdir()),'atlas-view-'))
  t.after(()=>rm(area,{recursive:true,force:true}))
  const root=join(area,'Workshop')
  await mkdir(root)
  return {area,root}
}

test('Only regular documents in an exact workspace can be examined',async t=>{
  const {root,area}=await fixture(t)
  await writeFile(join(area,'other.md'),'other')
  await writeFile(join(root,'draft.txt'),'ready')
  await symlink(join(area,'other.md'),join(root,'s.md'))
  await symlink(area,join(root,'shortcut'))
  await symlink(root,join(area,'alias'))
  for(const name of ['../other.md','s.md','shortcut/other.md','file:///other.md','./draft.txt',
    'C:\\other.md','..\\other.md','a//draft.txt',join(root,'draft.txt'),'draft.txt\0','missing.md','.',null,{}]){
    assert.equal(await inspectFile(root,name),null)
    assert.equal((await previewFile(root,name)).ok,false)
  }
  for(const dir of [join(area,'alias'),homedir(),'/','/System',tmpdir()]){
    assert.equal(await inspectFile(dir,'draft.txt'),null)
  }
  for(const part of ['.cache','Library','tokens','System','node_modules']){
    await mkdir(join(area,part))
    await writeFile(join(area,part,'draft.txt'),'blocked')
    assert.equal(await inspectFile(join(area,part),'draft.txt'),null)
    assert.equal(await inspectFile(area,part+'/draft.txt'),null)
  }
  assert.equal((await revealFile(root,'../other.md')).ok,false)
  await link(join(area,'other.md'),join(root,'hard.md'))
  assert.equal(await inspectFile(root,'hard.md'),null)
  for(const name of ['.hidden.md','auth.txt','access-token.txt','id_rsa.txt','credentials.docx','secret.md',
    'passwords.txt','my.p12.pdf','私钥.md','wallet.csv','secret.txt','file.exe','keychain.md','my\u202e.pdf']){
    await writeFile(join(root,name),'not shown')
    assert.equal(await inspectFile(root,name),null,name)
  }
})

test('Markdown is inert text. Pagination preserves Unicode and limits oversized documents', async t=>{
  const {root}=await fixture(t)
  const text='x'.repeat(15999)+'🍀'+'<script>ignore()</script>'
  await writeFile(join(root,'notes.md'),text)
  const info=await inspectFile(root,'notes.md')
  assert.equal(info.size,Buffer.byteLength(text))
  assert.deepEqual(Object.keys(info).sort(),['kind','modified','size'])
  const a=await previewFile(root,'notes.md'),b=await previewFile(root,'notes.md',2)
  assert.equal(a.text+b.text,text)
  assert.equal(a.pages,2)
  for(const page of [-1,0,1.5,3,20000,'2'])assert.equal((await previewFile(root,'notes.md',page)).ok,false)
  await truncate(join(root,'notes.md'),3*1024*1024)
  assert.equal((await previewFile(root,'notes.md')).ok,false)
  await writeFile(join(root,'sample.html'),text)
  assert.equal((await previewFile(root,'sample.html')).ok,false)
  await writeFile(join(root,'summary.txt'),'hello')
  assert.equal((await previewFile(root,'summary.txt')).text,'hello')
})

test('DOCX returns body text without loading relationships or executing document code', {skip:process.platform!=='darwin'},async t=>{
  const {root}=await fixture(t)
  const make=xml=>{
    const out=spawnSync('/usr/bin/python3',['-ISB','-c',[
      'import sys,zipfile,io','stream=io.BytesIO()',
      'with zipfile.ZipFile(stream,"w") as doc:',
      ' doc.writestr("word/document.xml",sys.stdin.buffer.read())',
      ' doc.writestr("unrelated","ignored part")',
      'sys.stdout.buffer.write(stream.getvalue())'
    ].join('\n')],{input:xml})
    assert.equal(out.status,0)
    return writeFile(join(root,'manual.docx'),out.stdout)
  }
  const xml='<document><body><p><r><t>Visible text</t><instrText>hidden</instrText></r></p></body></document>'
  await make(xml)
  assert.equal((await previewFile(root,'manual.docx')).text,'Visible text')
  await make('<!DOCTYPE document [<!ENTITY e "rejected">]>'+xml)
  assert.equal((await previewFile(root,'manual.docx')).ok,false)
})

function onePage(){
  const stream='0 0 0 rg 10 10 40 80 re f\n'
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R /Resources << >> >>',
    '<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream'
  ]
  let doc='%PDF-1.4\n'
  const offsets=[]
  objects.forEach((item,i)=>{
    offsets.push(doc.length)
    doc+=String(i+1)+' 0 obj\n'+item+'\nendobj\n'
  })
  const offset=doc.length
  doc+='xref\n0 5\n0000000000 65535 f \n'
  for(const n of offsets)doc+=String(n).padStart(10,'0')+' 00000 n \n'
  return doc+'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+offset+'\n%%EOF\n'
}

test('Quartz renders a synthetic PDF page into a nonempty, nonblank PNG', {skip:process.platform!=='darwin'},async t=>{
  const {root}=await fixture(t)
  await writeFile(join(root,'example.pdf'),onePage())
  const output=await previewFile(root,'example.pdf')
  assert.equal(output.ok,true,output.reason)
  const data=Buffer.from(output.png,'base64')
  assert.equal(data.subarray(1,4).toString(),'PNG')
  const pixels=inflateSync(data.subarray(41,41+data.readUInt32BE(33)))
  assert(pixels.filter(n=>n===0).length>4000)
  assert(pixels.includes(255))
  assert.equal((await previewFile(root,'example.pdf',2)).ok,false)
  await writeFile(join(root,'example.pdf'),'not PDF')
  assert.equal((await previewFile(root,'example.pdf')).ok,false)
})
