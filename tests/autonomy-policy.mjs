import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { parseAutonomyPatch } from '../server/services/autonomy-policy.ts'
import { recordStagedObservation, stagedSynchronization } from '../server/services/autonomy-sync.ts'

for (const input of [null, [], {}, {expectedRevision:0}, {expectedRevision:'0',enabled:true},
  {expectedRevision:0,enabled:1}, {expectedRevision:0,enabled:true,autoPublish:true},
  {expectedRevision:0,profiles:[{accountId:1,mode:'full',extra:true}]},
  {expectedRevision:0,profiles:[{accountId:1,mode:'full'},{accountId:1,mode:'manual'}]},
  {expectedRevision:0,profiles:[{accountId:1,mode:'unknown'}]},
  {expectedRevision:0,profiles:Array.from({length:251},(_,i)=>({accountId:i+1,mode:'manual'}))}]) {
  assert.throws(()=>parseAutonomyPatch(input),e=>e.status===400)
}
// A reported receipt is scoped, expiring and never an applied authorization.
{
  const db=new DatabaseSync(':memory:')
  const now=1700000000000
  const input={protocol:1,instanceId:'fixture-instance',receivedRevision:3,localPause:'legacy_unknown'}
  try {
    assert.equal(recordStagedObservation(db,1,4,3,input,now),true)
    assert.equal(stagedSynchronization(db,1,4,3,now).state,'received')
    assert.equal(stagedSynchronization(db,1,4,3,now).applied,false)
    assert.equal(stagedSynchronization(db,2,4,3,now).state,'not_reported')
    assert.equal(stagedSynchronization(db,1,5,3,now).state,'not_reported')
    assert.equal(stagedSynchronization(db,1,4,4,now).state,'awaiting_revision')
    assert.equal(stagedSynchronization(db,1,4,3,now-1).state,'not_reported')
    assert.equal(stagedSynchronization(db,1,4,3,now+300001).state,'not_reported')
    assert.equal(recordStagedObservation(db,1,4,3,{...input,receivedRevision:4},now),false)
    assert.equal(recordStagedObservation(db,1,4,3,{...input,localPause:'arbitrary secret'},now),false)
  } finally {db.close()}
}
const server=await startTestServer()
const db=new DatabaseSync(join(server.dataDir,'autoflow.db'))
const base='/operations/autonomy'
const expectStatus=(promise,status)=>assert.rejects(promise,e=>e.status===status)
try {
  const anon=createApiClient(server.base,'')
  const login=await anon('/auth/login',{method:'POST',body:JSON.stringify({email:server.email,password:server.password})})
  const api=createApiClient(server.base,login.token)
  const owner=db.prepare('SELECT id,organization_id org FROM users WHERE email=?').get(server.email)
  const create=(name)=>api('/social-accounts',{method:'POST',body:JSON.stringify({userId:owner.id,label:name,browserProfile:name})})
  const a=await create('Profile A'), b=await create('Profile B')
  const other=Number(db.prepare("INSERT INTO organizations(name) VALUES('Foreign')").run().lastInsertRowid)
  const otherOwner=Number(db.prepare("INSERT INTO users(organization_id,name,email,password_hash) VALUES(?,'Other','foreign@local','test')").run(other).lastInsertRowid)
  const foreign=Number(db.prepare("INSERT INTO social_accounts(organization_id,user_id,label,browser_profile) VALUES(?,?,'Foreign','Foreign')").run(other,otherOwner).lastInsertRowid)
  const snapshot=()=>({
    settings:db.prepare('SELECT * FROM organization_settings WHERE organization_id=?').get(owner.org),
    accounts:db.prepare('SELECT * FROM social_accounts WHERE organization_id=? ORDER BY id').all(owner.org),
    jobs:db.prepare('SELECT * FROM publication_jobs WHERE organization_id=? ORDER BY id').all(owner.org)
  })
  db.prepare('UPDATE social_accounts SET automation_paused=1 WHERE id=?').run(b.id)
  const vehicle=Number(db.prepare("INSERT INTO vehicles(organization_id,year,make,model) VALUES(?,2022,'VW','Nivus')").run(owner.org).lastInsertRowid)
  db.prepare("INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status) VALUES(?,?,?,'awaiting_confirmation')").run(owner.org,vehicle,b.id)
  const initial=await api(base)
  assert.equal(initial.enforcement,'staged_only')
  assert.equal(initial.enabled,false)
  assert(initial.profiles.every(p=>p.desiredMode==='disabled'&&p.acknowledgedRevision===null))
  assert(!initial.profiles.some(p=>p.accountId===foreign))
  const legacy=snapshot()
  const patch=body=>api(base,{method:'PATCH',body:JSON.stringify(body)})
  await expectStatus(anon(base),401)
  await expectStatus(patch({expectedRevision:initial.revision,enabled:true,profiles:[{accountId:a.id,mode:'full'},{accountId:foreign,mode:'manual'}]}),404)
  assert.deepEqual(await api(base+'/audit'),{events:[]})
  assert.equal((await api(base)).enabled,false)
  const configured=await patch({expectedRevision:initial.revision,enabled:true,profiles:[{accountId:a.id,mode:'supervised'},{accountId:b.id,mode:'full'}]})
  assert.equal(configured.revision,initial.revision+1)
  assert.equal(configured.changed,true)
  assert.equal(configured.profiles.find(p=>p.accountId===b.id).observed.state,'execution_or_review')
  assert.deepEqual(snapshot(),legacy,'Staged policy must not touch legacy settings, accounts or jobs')
  await expectStatus(patch({expectedRevision:initial.revision,enabled:false}),409)
  const noop=await patch({expectedRevision:configured.revision,enabled:true,profiles:[{accountId:a.id,mode:'supervised'}]})
  assert.equal(noop.changed,false)
  assert.equal(noop.revision,configured.revision)
  const audit=await api(base+'/audit')
  assert.equal(audit.events.length,1)
  assert.deepEqual(audit.events[0].changes,[{accountId:a.id,before:'disabled',after:'supervised'},{accountId:b.id,before:'disabled',after:'full'}])
  assert.equal(audit.events[0].actorUserId,owner.id)
  const extension=await api('/extension/autonomy-policy?accountId='+a.id)
  assert.equal(extension.profile.desiredMode,'supervised')
  assert.equal(extension.enforcement,'staged_only')
  assert(!Object.hasOwn(extension,'profiles'))
  await expectStatus(api('/extension/autonomy-policy?accountId='+foreign),403)
  await expectStatus(api('/extension/autonomy-policy?accountId=1&accountId=2'),400)
  const sellerEmail='seller-autonomy@local.test',password='strong-password-test-123'
  await api('/team/users',{method:'POST',body:JSON.stringify({name:'Seller',email:sellerEmail,password,role:'seller'})})
  const sellerId=db.prepare('SELECT id FROM users WHERE email=?').get(sellerEmail).id
  const sellerLogin=await anon('/auth/login',{method:'POST',body:JSON.stringify({email:sellerEmail,password})})
  const seller=createApiClient(server.base,sellerLogin.token)
  await expectStatus(seller(base),403)
  await expectStatus(seller(base+'/audit'),403)
  await expectStatus(seller(base,{method:'PATCH',body:JSON.stringify({expectedRevision:configured.revision,enabled:false})}),403)
  await expectStatus(seller('/extension/autonomy-policy?accountId='+a.id),403)
  db.prepare('UPDATE social_accounts SET user_id=? WHERE id=?').run(sellerId,a.id)
  const changed=await api(base)
  assert(changed.revision>configured.revision)
  assert.equal(changed.profiles.find(p=>p.accountId===a.id).desiredMode,'disabled')
  await expectStatus(patch({expectedRevision:configured.revision,profiles:[{accountId:a.id,mode:'full'}]}),409)
  assert.equal((await seller('/extension/autonomy-policy?accountId='+a.id)).profile.desiredMode,'disabled')
  const stopped=await patch({expectedRevision:changed.revision,enabled:false})
  assert(stopped.profiles.every(p=>!p.desiredAutomaticConsumption))
  assert.equal(stopped.profiles.find(p=>p.accountId===b.id).desiredMode,'full')
  assert.equal((await api(base+'/audit')).events.length,2)
  assert.equal(db.prepare('SELECT automation_paused FROM social_accounts WHERE id=?').get(b.id).automation_paused,1)
  assert.equal(db.prepare('SELECT status FROM publication_jobs WHERE social_account_id=?').get(b.id).status,'awaiting_confirmation')
  assert.deepEqual(db.prepare('SELECT * FROM organization_settings WHERE organization_id=?').get(owner.org),legacy.settings)
  assert.equal(db.prepare('SELECT enabled FROM autonomy_policies WHERE organization_id=?').get(other).enabled,0)
  console.log('OK: staged autonomy, strict input, admin permissions, scoped reads, atomic batch, revision, identity invalidation, audit and legacy preservation.')
} finally { db.close(); await server.close() }
