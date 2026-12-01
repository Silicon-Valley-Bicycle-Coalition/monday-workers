import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SERVICE, addCommand, decode, encode, mergeEnv, parseArgs, readEnv, withUnlocked, writeEnv } from './keychain-env.mjs';

const KC = '/Users/x/Library/Keychains/test.keychain-db';

function recorder(replies = () => ({ code: 0, stdout: '', stderr: '' })) {
  const calls = [];
  const security = async (call) => { calls.push(call); return replies(call); };
  return { calls, security };
}

describe('parseArgs', () => {
  it('splits the command after --', () => {
    assert.deepEqual(parseArgs(['run', '--env', 'sandbox', '--', 'node', 'x.mjs', '--env', 'production']), {
      action: 'run', env: 'sandbox', file: undefined, command: ['node', 'x.mjs', '--env', 'production'],
    });
  });

  it('takes --env=name and an import file', () => {
    assert.deepEqual(parseArgs(['import', '.env.production', '--env=production']), {
      action: 'import', env: 'production', file: '.env.production', command: [],
    });
  });

  it('rejects what it cannot run', () => {
    assert.throws(() => parseArgs([]), /unknown action/);
    assert.throws(() => parseArgs(['run', '--env', 'sandbox']), /needs a command/);
    assert.throws(() => parseArgs(['names']), /needs --env/);
    assert.throws(() => parseArgs(['names', '--env', 'Prod"; rm']), /bad --env/);
    assert.throws(() => parseArgs(['import', '--env', 'sandbox']), /exactly one file/);
    assert.throws(() => parseArgs(['lock', '--', 'ls']), /only run/);
  });
});

describe('encoding', () => {
  it('round-trips multi-line text with quotes and unicode', () => {
    const text = 'A=1\nB="two words"\n# comment\nC=café\n';
    assert.equal(decode(`${encode(text)}\n`), text);
    assert.match(encode(text), /^[A-Za-z0-9+/=]+$/);
  });
});

describe('mergeEnv', () => {
  it('lets the shell win, like node --env-file', () => {
    assert.deepEqual(mergeEnv({ TOKEN: 'stored', ONLY: 'stored' }, { TOKEN: 'shell' }), { TOKEN: 'shell', ONLY: 'stored' });
  });
});

describe('addCommand', () => {
  it('puts the value in the stdin line, base64', () => {
    const line = addCommand('sandbox', 'TOKEN=abc\n', KC);
    assert.equal(line, `add-generic-password -U -s ${SERVICE} -a sandbox -l ${SERVICE}-sandbox -w ${encode('TOKEN=abc\n')} "${KC}"\n`);
    assert.doesNotMatch(line, /TOKEN=abc/);
  });

  it('refuses names and paths that would break the line', () => {
    assert.throws(() => addCommand('a b', 'X=1', KC), /bad env name/);
    assert.throws(() => addCommand('sandbox', 'X=1', '/tmp/"x'), /double quote/);
  });
});

describe('writeEnv', () => {
  it('sends the value on stdin, never in the arguments', async () => {
    const { calls, security } = recorder();
    await writeEnv(security, 'production', 'TOKEN=secret-value\n', KC);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ['-i']);
    assert.ok(!calls[0].args.join(' ').includes(encode('TOKEN=secret-value\n')));
    assert.ok(calls[0].input.includes(encode('TOKEN=secret-value\n')));
  });

  it('treats stderr from security -i as a failure', async () => {
    const { security } = recorder(() => ({ code: 0, stdout: '', stderr: 'SecKeychainItemCreateFromContent: failed' }));
    await assert.rejects(writeEnv(security, 'production', 'A=1', KC), /could not store production/);
  });
});

describe('readEnv', () => {
  it('parses the stored file', async () => {
    const stored = encode('TOKEN=abc\nQUOTED="x y"\n');
    const { calls, security } = recorder(() => ({ code: 0, stdout: `${stored}\n`, stderr: '' }));
    assert.deepEqual(await readEnv(security, 'sandbox', KC), { TOKEN: 'abc', QUOTED: 'x y' });
    assert.deepEqual(calls.map((c) => c.args), [['find-generic-password', '-s', SERVICE, '-a', 'sandbox', '-w', KC]]);
  });

  it('says which environment is missing', async () => {
    const { security } = recorder(() => ({ code: 44, stdout: '', stderr: 'not found' }));
    await assert.rejects(readEnv(security, 'dev', KC), /no stored environment "dev"/);
  });
});

describe('withUnlocked', () => {
  it('refuses without a terminal and touches nothing', async () => {
    const { calls, security } = recorder();
    await assert.rejects(withUnlocked(security, async () => 'x', { keychain: KC, tty: false }), /needs a terminal/);
    assert.equal(calls.length, 0);
  });

  it('unlocks on the terminal, runs, then locks', async () => {
    const { calls, security } = recorder();
    assert.equal(await withUnlocked(security, async () => 'value', { keychain: KC, tty: true }), 'value');
    assert.deepEqual(calls.map((c) => [c.args, c.inherit ?? false]), [
      [['unlock-keychain', KC], true],
      [['lock-keychain', KC], false],
    ]);
  });

  it('locks again when the work fails or the password is wrong', async () => {
    const failing = recorder();
    await assert.rejects(withUnlocked(failing.security, async () => { throw new Error('boom'); }, { keychain: KC, tty: true }), /boom/);
    assert.deepEqual(failing.calls.at(-1).args, ['lock-keychain', KC]);

    const wrong = recorder(({ args }) => ({ code: args[0] === 'unlock-keychain' ? 51 : 0, stdout: '', stderr: '' }));
    let ran = false;
    await assert.rejects(withUnlocked(wrong.security, async () => { ran = true; }, { keychain: KC, tty: true }), /could not unlock/);
    assert.equal(ran, false);
    assert.deepEqual(wrong.calls.at(-1).args, ['lock-keychain', KC]);
  });
});
