const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const dayjs = require('dayjs');
const calendar = 'apps/frontend/src/components/launches/';
const social = 'libraries/nestjs-libraries/src/integrations/social/';
const read = path => fs.readFileSync(path, 'utf8');
const compile = (source, fileName) => {
  const out = ts.transpileModule(source, {
    fileName, reportDiagnostics: true, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
      experimentalDecorators: true, jsx: ts.JsxEmit.ReactJSX
    }
  });
  assert.deepEqual(out.diagnostics.map(d => d.messageText), []);
  return out.outputText;
};
for (const path of ['filters.tsx','calendar.context.tsx','calendar.tsx']) {
  const source = read(calendar + path);
  compile(source, path);
  assert.doesNotMatch(source, /(?:startOf|endOf)\('isoWeek'\)|isoWeekday\(/);
}
const filters = read(calendar + 'filters.tsx');
const code = filters.match(/function getDateRange[\s\S]*?\n}/)[0];
const range = Function('newDayjs', compile(code,'test.ts') + ';return getDateRange')(dayjs);
require('dayjs/locale/en-gb');
for (const locale of ['en','en-gb']) {
  dayjs.locale(locale);
  for (const sunday of ['2026-12-20','2025-12-28','2024-02-25','2026-03-22','2026-10-25']) {
    const date = dayjs(sunday);
    for (let i=0; i<7; i++) {
      assert.deepEqual(range('week',date.add(i,'day').format('YYYY-MM-DD')), {
        startDate:sunday, endDate:date.add(6,'day').format('YYYY-MM-DD')
      });
    }
  }
}
for (const page of [false,true]) {
  const file = page ? 'linkedin.page.provider.ts' : 'linkedin.provider.ts';
  const source = read(social + file);
  compile(source,file);
  assert.doesNotMatch(source,/prompt=none/);
  const scopes = source.match(/scopes = \[([\s\S]*?)\]/)[1].match(/\w+/g);
  assert.deepEqual(scopes,page ? ['w_member_social','r_basicprofile','rw_organization_admin','w_organization_social','r_organization_social'] : ['openid','profile','w_member_social']);
  if(page) {
    assert.doesNotMatch(source,/\/userinfo|process.env.LINKEDIN_CLIENT_/);
    assert.equal(source.match(/LINKEDIN_PAGE_CLIENT_ID/g).length,3);
    assert.equal(source.match(/LINKEDIN_PAGE_CLIENT_SECRET/g).length,2);
  }
}
console.log('Passed calendar ranges, provider configuration and TypeScript syntax');

// Exercise the actual provider helper with no credentials or network access.
async function testMemberAnalytics() {
  const filename = 'linkedin.member.analytics.ts';
  const js = ts.transpileModule(read(social + filename), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText;
  const api = {};
  const calls = [];
  let denied = false;
  let deleted = false;
  const fake = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer analytics');
    calls.push(url);
    if (denied) return new Response(null, { status: 401 });
    if (url.includes('POST_SAVE')) return new Response(null, { status: 403 });
    return Response.json({ elements: [{ count: url.includes('COMMENT') ? 0 : 19 }] });
  };
  const mocks = id => {
    if (id === 'dayjs') return dayjs;
    if (id.endsWith('redis.service')) return { ioRedis: {
      get: async () => 'analytics', eval: async () => { deleted = true; }
    }};
    if (id.endsWith('encryption.service')) return { EncryptionService: class {decrypt(s) {return s;}} };
    throw new Error(id);
  };
  Function('exports', 'require', 'fetch', js)(api, mocks, fake);
  assert.equal(api.memberEntity('urn:li:ugcPost:123'), '(ugc:urn%3Ali%3AugcPost%3A123)');
  assert.equal(api.memberEntity('urn:li:share:123'), '(share:urn%3Ali%3Ashare%3A123)');
  assert.equal(api.memberEntity('urn:li:activity:123'), null);
  assert.notEqual(api.memberKey('one','123'), api.memberKey('two','123'));
  const stats = () => api.memberStats('test', 'urn:li:share:123', 30, '202611');
  const data = await stats();
  assert.equal(calls.length, 6);
  assert.ok(calls.every(url => url.includes('aggregation=TOTAL&dateRange=')));
  assert.equal(data.length, 5);
  assert.equal(data.find(m => m.label === 'Comments').data[0].total, '0');
  assert.equal(data[0].data[0].total, '19');
  assert.equal(deleted, false);
  denied = true;
  await assert.rejects(stats, e => e.status === 401);
  assert.ok(deleted);
  console.log('Passed member analytics entity, scope, zero, partial and revoked token tests');
}
testMemberAnalytics().catch(error => {console.error(error); process.exitCode = 1;});

// X OAuth grant lifecycle and both transports, without contacting X.
async function testX() {
  const source = read(social + 'x.provider.ts');
  compile(source, 'x.provider.ts');
  const callback = read(calendar + 'continue.integration.tsx');
  compile(callback, 'continue.integration.tsx');
  assert.match(callback, /provider === 'x' && searchParams.oauth_token/);
  const methods = source.slice(source.indexOf('  private oauthClient('), source.indexOf('  private signOAuth1('));
  const env = { X_CLIENT_ID: 'id', X_CLIENT_SECRET: 'secret', FRONTEND_URL: 'https://example.org' };
  const uri = env.FRONTEND_URL + '/integrations/social/x';
  class Client {
    constructor(config) { this.config = config; }
    generateOAuth2AuthLink(url, {scope}) {
      assert.equal(url, uri);
      assert.equal(this.config.clientId, 'id');
      for (const s of ['offline.access','media.write','tweet.write']) assert.ok(scope.includes(s));
      return {state:'state', codeVerifier:'proof', url:'auth'};
    }
    loginWithOAuth2(options) {
      assert.deepEqual(options, {code:'code', codeVerifier:'proof', redirectUri:uri});
      return {client:{v2:{me:async()=>({data:{id:'123', username:'user'}})}},
        accessToken:'access',refreshToken:'refresh',expiresIn:7200};
    }
    refreshOAuth2Token(token) {
      assert.equal(token, 'refresh');
      return {accessToken:'new',refreshToken:'rotated',expiresIn:7200};
    }
    generateAuthLink() { return {oauth_token:'legacy',oauth_token_secret:'key'}; }
  }
  const Provider = Function('TwitterApi','process',compile('class Provider {'+methods+'}', 'provider.ts')+';return Provider')(Client,{env});
  const x = new Provider();
  const auth = await x.generateAuthUrl();
  const grant = await x.authenticate({...auth,code:'code'});
  assert.equal(grant.id,'123');
  assert.equal((await x.getClient(grant.accessToken)).config,'access');
  const next = await x.refreshToken(grant.refreshToken);
  assert.equal(next.refreshToken,'rotated');
  assert.equal(x.authorization(next.accessToken,uri),'Bearer new');
  assert.equal((await x.getClient('old:key')).config.accessSecret,'key');
  delete env.X_CLIENT_SECRET;
  await assert.rejects(x.generateAuthUrl());
  delete env.X_CLIENT_ID;
  assert.equal((await x.generateAuthUrl()).state,'legacy');
  console.log('Passed X OAuth 2.0 and legacy client checks');
}
testX().catch(error => { console.error(error); process.exitCode = 1; });
