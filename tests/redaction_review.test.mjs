import test from 'node:test';
import assert from 'node:assert/strict';
import { rulesForSend, previewMessage } from '../backend/lib/redaction_review.mjs';
import { detectCredentials, redactTextForSend } from '../backend/lib/redaction.mjs';

const pass = 'Gd8mN5AzR14k';
const symbolPass = 'ArPsqwfFmG&mn@';
// Use a low-entropy fixture that still matches the strict API key rule.
const strong = 'sk-proj-' + 'Ab0'.repeat(7);
const sample = '服务器登录密码是 ' + pass;
const missed = '🙂 测试一下，密码是' + symbolPass;
const scope = { backend: 'codex', sid: 'sessionA', clientMessageId: 'message001' };
const options = { vault: false, mode: 'ai', rules: [], scope, scan: async () => ({ spans: [], limited: false }) };
const matches = (text, rules) => detectCredentials(text, { rules, vault: false }).map(x => x.value);
const fromModel = (...values) => async text => ({
  spans: values.map(value => {
    const start = text.indexOf(value);
    assert.ok(start >= 0);
    return [start, start + value.length];
  }),
  limited: false,
});

async function select(text, opts = options) {
  const { choices } = await previewMessage(text, opts);
  return { length: text.length, refs: [choices[0].ref] };
}

test('disabled and strict-only modes do not run the model', async () => {
  const opts = { ...options, scan: async () => assert.fail('scanner called') };
  for (const mode of ['off','local']) {
    const text = 'Bearer ' + strong;
    const expected = mode === 'off' ? [] : [strong];
    assert.equal((await previewMessage(text, { ...opts, mode })).count, expected.length);
    assert.deepEqual(matches(text, await rulesForSend(text, { ...opts, mode })), expected);
  }
});

test('model-only result is previewed and masked at the correct UTF-16 offsets', async () => {
  assert.deepEqual(matches(missed, await rulesForSend(missed, options)), []);
  const opts = { ...options, scan: fromModel(symbolPass) };
  const preview = await previewMessage(missed, opts);
  assert.equal(preview.pending, 1);
  assert.equal(preview.modelScan, 'ready');
  assert.ok(!JSON.stringify(preview).includes(symbolPass));
  const [choice] = preview.choices;
  assert.equal(missed.slice(choice.start, choice.end), symbolPass);
  assert.equal(choice.category, 'pwd');
  const vault = {
    listManualSecretsForRedaction: () => [],
    upsertTempSecret({category}) { return { name: 'oneui_' + category + '_12345678' }; },
  };
  const masked = redactTextForSend(missed, { rules: await rulesForSend(missed, opts), vault });
  assert.equal(masked.displayText, missed.replace(symbolPass, 'oneui_pwd_12345678'));
});

test('incomplete AI review blocks dispatch and still reports local preview matches', async () => {
  const scans = [
    [async () => null, 'unavailable'],
    [async () => { throw Error('failure'); }, 'unavailable'],
    [async () => ({ spans: [], limited: true }), 'limited'],
    [async () => ({ spans: [], limited: false }), 'ready'],
  ];
  const text = 'Bearer ' + strong + '\n' + sample;
  for (const [scan, state] of scans) {
    const opts = { ...options, scan };
    const preview = await previewMessage(text, opts);
    assert.equal(preview.modelScan, state);
    assert.equal(preview.pending, 1);
    if (state === 'ready') {
      assert.deepEqual(matches(text, await rulesForSend(text, opts)), [strong, pass]);
    } else {
      await assert.rejects(rulesForSend(text, opts), { code: 'PRIVACY_REVIEW_INCOMPLETE' });
    }
  }
});

test('normalizes model spans around quotes, auth headers and existing placeholders', async () => {
  const quoted = '数据库口令为“' + symbolPass + '”。';
  assert.deepEqual(matches(quoted, await rulesForSend(quoted, {
    ...options, scan: fromModel('“' + symbolPass),
  })), [symbolPass]);
  const bearerValue = 'Kp3TmVn27dmR84AqwxN94u2';
  const auth = 'Authorization: Bearer ' + bearerValue;
  assert.deepEqual(matches(auth, await rulesForSend(auth, {
    ...options, scan: fromModel(' Bearer ' + bearerValue),
  })), [bearerValue]);
  const placeholder = 'oneui_pwd_1234abcd';
  const text = '口令是 ' + placeholder;
  assert.deepEqual(matches(text, await rulesForSend(text, {
    ...options, scan: fromModel(' ' + placeholder),
  })), []);
});

test('model extends partial strict matches, and passwords protected by manual or custom rules win', async () => {
  const text = 'Bearer ' + strong + '.more';
  const opts = { ...options, scan: fromModel(strong + '.more') };
  assert.deepEqual((await previewMessage(text,opts)).choices,[]);
  assert.deepEqual(matches(text, await rulesForSend(text,opts)), [strong + '.more']);
  const exceptions = await select(sample);
  const custom = [{id:'protect',pattern:pass.slice(0,6),category:'pwd'}];
  assert.deepEqual((await previewMessage(sample,{ ...options,rules:custom })).choices,[]);
  assert.deepEqual(matches(sample, await rulesForSend(sample,{ ...options,rules:custom,exceptions })),[pass]);
  const vault = { listManualSecretsForRedaction: () => [{value:pass,name:'manual'}] };
  const rules = await rulesForSend(sample,{ ...options, vault,exceptions });
  assert.equal(detectCredentials(sample,{rules,vault})[0].ruleId,'vault:manual');
});

test('draft exceptions apply to one occurrence and are bound to session, backend, text and message id', async () => {
  const text = sample + '\n' + sample;
  const exceptions = await select(text);
  assert.deepEqual(matches(text,await rulesForSend(text,{ ...options,exceptions })),[pass]);
  for (const arg of [{sid:'other'}, {backend:'hermes'}, {clientMessageId:'message002'}]) {
    const rules = await rulesForSend(text, { ...options, scope:{ ...scope, ...arg },exceptions });
    assert.deepEqual(matches(text,rules),[pass,pass]);
  }
  const edited = text.replace('登录','后台');
  assert.deepEqual(matches(edited,await rulesForSend(edited,{ ...options,exceptions })),[pass,pass]);
  const modelOpts = { ...options, scan: fromModel(symbolPass) };
  const modelException = await select(missed, modelOpts);
  assert.deepEqual(matches(missed,await rulesForSend(missed,{ ...modelOpts,exceptions:modelException })),[]);
});

test('revise-and-resend releases only a selected match in the added draft', async () => {
  const exceptions = await select(sample);
  const text = sample + '\n\n【补充修正】\n' + sample;
  const rules = await rulesForSend(text, { ...options,exceptions });
  const [hit] = detectCredentials(text,{rules,vault:false});
  assert.deepEqual(matches(text,rules),[pass]);
  assert.equal(hit.start,sample.indexOf(pass));
});

test('model spans across lines leave separate choices and preserve assignment syntax', async () => {
  const text = missed + '\npassword=' + pass;
  const opts = { ...options, scan: fromModel(symbolPass+'\npassword='+pass) };
  const { choices } = await previewMessage(text, opts);
  assert.deepEqual(choices.map(c => text.slice(c.start,c.end)), [symbolPass,pass]);
  const exceptions = await select(text,opts);
  assert.deepEqual(matches(text,await rulesForSend(text,{ ...opts,exceptions })), [pass]);
});
