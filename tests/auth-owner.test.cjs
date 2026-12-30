const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../js/auth.js'),'utf8');
function fixture() {
    let read=0, loaded=0, reload=0, queried=[], verification=0, reset=[], signIn=[], removed=[], signOut=0, callbacks={}, membership={exists:true,data:()=>({role:'owner',enabled:true,email:'fictional-owner@example.invalid'})};
    let live = {uid:'demo-owner',email:'fictional-owner@example.invalid',emailVerified:true,reload:async()=>{},getIdTokenResult:async()=>({claims:{email_verified:true,email:'fictional-owner@example.invalid'}}),sendEmailVerification:async()=>{verification++}};
    const dom = new Map();
    function el(id) {
        if (!dom.has(id)) dom.set(id,{id,style:{},dataset:{},classList:{active:false,add(){this.active=true},remove(){this.active=false},toggle(){this.active=!this.active}},hidden:false,inert:false,value:'',cleared:false,replaceChildren(){this.cleared=true},listeners:{},addEventListener(type,fn){this.listeners[type]=fn}});
        return dom.get(id);
    }
    const window = {
        document:{getElementById:el,querySelector:()=>el('main'),querySelectorAll:()=>[]},
        addEventListener(type,fn){callbacks[type]=fn;}, location:{reload(){reload++}},
        localStorage:{getItem(){throw Error('Old stored session MUST NOT be read');},setItem(){throw Error('Custom session MUST NOT be written');},removeItem(k){removed.push(k);}},
        playersManager:{loadPlayers(){loaded++}},
        db:{collection(name){assert.equal(name,'members');return {doc(uid){queried.push(uid);return {get:async opts=>{read++;assert.equal(opts.source,'server');return membership;}}}}}},
        authFirebase:{get currentUser(){return live},onAuthStateChanged(cb){callbacks.state=cb},signInWithEmailAndPassword:async(email,pass)=>{signIn.push([email,pass]);},sendPasswordResetEmail:async email=>reset.push(email),signOut:async()=>{signOut++;live=null;}}
    };
    vm.runInNewContext(source,{window,module:{exports:{}}});
    window.auth.init();
    return {window,auth:window.auth,el,callbacks,live,metrics:()=>({read,loaded,reload,queried,verification,reset,signIn,removed,signOut}),setLive(v){live=v},setMembership(v){membership=v}};
}
test('signed-out gate and legacy storage removal only; never reads old session',async()=>{
    const f=fixture(); assert.equal(f.auth.currentUser,null); assert.equal(f.el('main').inert,true);
    f.setLive(null); await f.callbacks.state(null);
    assert.deepEqual(f.metrics().removed,['palometas_session']); assert.equal(f.metrics().read,0); assert.equal(f.metrics().loaded,0);
});
test('verified owner reaches private players exactly after verified own doc',async()=>{
    const f=fixture(); assert.equal(await f.auth.checkSession(f.live),true);
    assert.equal(f.auth.currentUser.uid,'demo-owner'); assert.equal(f.auth.currentUser.isOwner,true); assert.equal(f.el('main').inert,false);
    assert.equal(f.metrics().loaded,1); assert.deepEqual(f.metrics().queried,['demo-owner']);
});
test('unverified user never accesses members or players; verification is explicit',async()=>{
    const f=fixture(); f.live.emailVerified=false; assert.equal(await f.auth.checkSession(f.live),false);
    assert.equal(f.metrics().read,0); assert.equal(f.metrics().loaded,0); assert.equal(f.metrics().verification,0);
    assert.equal(f.el('login-verify-send').hidden,false); await f.auth.sendVerification(); assert.equal(f.metrics().verification,1);
});
test('claim not verified blocks even if SDK emailVerified is true',async()=>{
    const f=fixture(); f.live.getIdTokenResult=async()=>({claims:{email_verified:false,email:f.live.email}}); assert.equal(await f.auth.checkSession(f.live),false); assert.equal(f.metrics().read,0);
});
test('unknown, disabled, coach, or mismatched membership must not unlock',async()=>{
    for(const m of [{exists:false}, {exists:true,data:()=>({role:'owner',enabled:false,email:'fictional-owner@example.invalid'})},{exists:true,data:()=>({role:'coach',enabled:true,email:'fictional-owner@example.invalid'})},{exists:true,data:()=>({role:'owner',enabled:true,email:'different@example.invalid'})}]){
        const f=fixture();f.setMembership(m);assert.equal(await f.auth.checkSession(f.live),false);assert.equal(f.auth.currentUser,null);assert.equal(f.metrics().loaded,0);assert.equal(f.el('main').inert,true);
    }
});
test('network failure stays closed',async()=>{
    const f=fixture(); f.live.reload=async()=>{throw Error('offline')}; assert.equal(await f.auth.checkSession(f.live),false); assert.equal(f.auth.currentUser,null); assert.equal(f.metrics().loaded,0);
});
test('password is only passed to Firebase and does not open gate until callback',async()=>{
    const f=fixture(),input=f.el('login-password');input.value='demo-only-not-a-real-password';f.el('login-email').value=' Fictional-Owner@example.invalid ';
    f.el('login-form').listeners.submit({preventDefault(){}}); await new Promise(resolve=>setImmediate(resolve));assert.equal(input.value,''); assert.deepEqual(f.metrics().signIn,[['fictional-owner@example.invalid','demo-only-not-a-real-password']]); assert.equal(f.metrics().loaded,0);
});
test('signout invalidates pending check and reloads without reopening',async()=>{
    const f=fixture(); let finish; f.live.reload=()=>new Promise(resolve=>finish=resolve); const pending=f.auth.checkSession(f.live); await f.auth.logout(); finish(); assert.equal(await pending,false); assert.equal(f.auth.currentUser,null); assert.equal(f.metrics().signOut,1); assert.equal(f.metrics().reload,1); assert.equal(f.metrics().loaded,0);
});
test('reset requires explicit click and never unlocks',async()=>{
    const f=fixture();f.el('login-email').value='fictional-owner@example.invalid'; assert.equal(f.metrics().reset.length,0);await f.auth.resetPassword();assert.deepEqual(f.metrics().reset,['fictional-owner@example.invalid']);assert.equal(f.metrics().loaded,0);
});

test('revocation after owner session purges private DOM and manager state',async()=>{
    const f=fixture(); f.window.playersManager.players=[{id:'demo-private'}]; f.window.playersManager.allPlayers=[{id:'demo-private'}];
    f.window.matchesManager={matches:[{id:'demo-match'}]};
    f.window.libraryManager={exercises:[{id:'demo-play'}],releasePreview(){}};
    f.window.trainingsManager={selectedIds:['demo-private'],keeperId:'demo-private',draftIds:new Set(['demo-private']),rosterSignature:'demo-name'};
    assert.equal(await f.auth.checkSession(f.live),true);
    f.setLive(null); await f.auth.checkSession(null);
    assert.equal(f.el('main').cleared,true); assert.equal(f.el('sidebar').cleared,true); assert.equal(f.auth.currentUser,null);
    assert.equal(f.window.playersManager.players.length,0); assert.equal(f.window.playersManager.allPlayers.length,0);
    assert.equal(f.window.matchesManager.matches.length,0); assert.equal(f.window.libraryManager.exercises.length,0);
    assert.equal(f.window.trainingsManager.selectedIds.length,0); assert.equal(f.window.trainingsManager.rosterSignature,'');
});
