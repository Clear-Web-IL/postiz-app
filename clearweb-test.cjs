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
