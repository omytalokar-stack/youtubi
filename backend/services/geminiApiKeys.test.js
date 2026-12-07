import assert from 'node:assert/strict';
import test from 'node:test';

for (const name of Object.keys(process.env)) {
  if (/^GEMINI_API_KEY(?:_\d+)?$/.test(name)) delete process.env[name];
}
process.env.GEMINI_API_KEY = 'test-key-one';
process.env.GEMINI_API_KEY_2 = 'test-key-two';
process.env.GEMINI_API_KEYS = '';

const {
  GEMINI_HTTP_TIMEOUT_MS, GEMINI_TEXT_MODELS,
  getGeminiErrorDetails, withGeminiKey, withGeminiModels, resetGeminiKeyStateForTests
} = await import('./geminiApiKeys.js');

test('configures the requested model cascade and 25-second Gemini HTTP timeout', () => {
  assert.deepEqual(GEMINI_TEXT_MODELS, [
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite'
  ]);
  assert.equal(GEMINI_HTTP_TIMEOUT_MS, 25_000);
});

test('withGeminiKey rotates keys and retries 404, 403, 429, and 503 responses', async () => {
  resetGeminiKeyStateForTests();
  for (const status of [404, 403, 429, 503]) {
    resetGeminiKeyStateForTests();
    const seenKeys = [];
    let call = 0;
    const result = await withGeminiKey(async (key) => {
      seenKeys.push(key);
      if (call++ === 0) throw Object.assign(new Error('Retryable response'), { status });
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.deepEqual(seenKeys, ['test-key-one', 'test-key-two']);
  }
});

test('withGeminiKey rotates keys for HTTP 400 FAILED_PRECONDITION responses', async () => {
  resetGeminiKeyStateForTests();
  const seenKeys = [];
  const result = await withGeminiKey(async (key) => {
    seenKeys.push(key);
    if (seenKeys.length === 1) {
      throw Object.assign(
        new Error('400 FAILED_PRECONDITION: User location is not supported for the API use.'),
        { status: 400, code: 'FAILED_PRECONDITION' }
      );
    }
    return 'recovered';
  });

  assert.equal(result, 'recovered');
  assert.deepEqual(seenKeys, ['test-key-one', 'test-key-two']);
});

test('withGeminiKey rotates keys for HTTP 400 invalid API key responses', async () => {
  resetGeminiKeyStateForTests();
  const seenKeys = [];
  const invalidKeyResponse = JSON.stringify({
    error: {
      code: 400,
      message: 'API key not valid. Please pass a valid API key.',
      status: 'INVALID_ARGUMENT',
      reason: 'API_KEY_INVALID'
    }
  });
  const result = await withGeminiKey(async (key) => {
    seenKeys.push(key);
    if (seenKeys.length === 1) throw new Error(invalidKeyResponse);
    return 'recovered';
  });

  assert.equal(result, 'recovered');
  assert.deepEqual(seenKeys, ['test-key-one', 'test-key-two']);
});

test('withGeminiKey rotates when the SDK exposes FAILED_PRECONDITION only in a JSON error message', async () => {
  resetGeminiKeyStateForTests();
  const seenKeys = [];
  const errorMessage = JSON.stringify({
    error: {
      code: 400,
      message: 'User location is not supported for the API use.',
      status: 'FAILED_PRECONDITION'
    }
  });
  const result = await withGeminiKey(async (key) => {
    seenKeys.push(key);
    if (seenKeys.length === 1) throw new Error(errorMessage);
    return 'recovered';
  });

  assert.equal(result, 'recovered');
  assert.deepEqual(seenKeys, ['test-key-one', 'test-key-two']);
  const details = getGeminiErrorDetails(new Error(errorMessage));
  assert.equal(details.status, 400);
  assert.equal(details.code, 'FAILED_PRECONDITION');
});

test('withGeminiKey returns the final FAILED_PRECONDITION after all keys fail', async () => {
  resetGeminiKeyStateForTests();
  const seenKeys = [];
  const errorMessage = JSON.stringify({
    error: {
      code: 400,
      message: 'User location is not supported for the API use.',
      status: 'FAILED_PRECONDITION'
    }
  });

  await assert.rejects(
    withGeminiKey(async (key) => {
      seenKeys.push(key);
      throw new Error(errorMessage);
    }, undefined, { logFailure: false }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'FAILED_PRECONDITION');
      assert.equal(error.geminiKeyFailoverExhausted, true);
      assert.match(error.message, /User location is not supported/);
      return true;
    }
  );
  assert.deepEqual(seenKeys, ['test-key-one', 'test-key-two']);
});

test('withGeminiModels stops model fallback after every key returns FAILED_PRECONDITION', async () => {
  resetGeminiKeyStateForTests();
  const calls = [];
  const errorMessage = JSON.stringify({
    error: {
      code: 400,
      message: 'User location is not supported for the API use.',
      status: 'FAILED_PRECONDITION'
    }
  });

  await assert.rejects(
    withGeminiModels(['model-a', 'model-b'], async (key, model) => {
      calls.push({ key, model });
      throw new Error(errorMessage);
    }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'FAILED_PRECONDITION');
      assert.equal(error.geminiKeyFailoverExhausted, true);
      assert.match(error.message, /User location is not supported/);
      return true;
    }
  );
  assert.deepEqual(calls, [
    { key: 'test-key-one', model: 'model-a' },
    { key: 'test-key-two', model: 'model-a' }
  ]);
});

test('rotates keys when the SDK returns its status-less retryable HTTP wrapper', async () => {
  resetGeminiKeyStateForTests();
  const seenKeys = [];
  const result = await withGeminiKey(async (key) => {
    seenKeys.push(key);
    if (seenKeys.length === 1) throw new Error('Retryable HTTP Error:');
    return 'recovered';
  });

  assert.equal(result, 'recovered');
  assert.deepEqual(seenKeys, ['test-key-one', 'test-key-two']);
});

test('discovers numbered and listed keys in order, filtering duplicates and placeholders', async (t) => {
  const originalEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      name === 'GEMINI_API_KEY' || name === 'GEMINI_API_KEYS' || /^GEMINI_API_KEY_\d+$/.test(name)
    )
  );
  for (const name of Object.keys(process.env)) {
    if (name === 'GEMINI_API_KEYS' || /^GEMINI_API_KEY(?:_\d+)?$/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    GEMINI_API_KEY: ' main-key ',
    GEMINI_API_KEY_2: 'numbered-two',
    GEMINI_API_KEY_3: 'numbered-three',
    GEMINI_API_KEY_4: 'numbered-four',
    GEMINI_API_KEY_5: 'numbered-five',
    GEMINI_API_KEY_6: 'numbered-six',
    GEMINI_API_KEY_7: 'numbered-seven',
    GEMINI_API_KEY_10: 'numbered-ten',
    GEMINI_API_KEYS: 'listed-one, placeholder\n listed-two \n numbered-two'
  });
  resetGeminiKeyStateForTests();
  t.after(() => {
    for (const name of Object.keys(process.env)) {
      if (name === 'GEMINI_API_KEYS' || /^GEMINI_API_KEY(?:_\d+)?$/.test(name)) delete process.env[name];
    }
    Object.assign(process.env, originalEnvironment);
    resetGeminiKeyStateForTests();
  });

  const seenKeys = [];
  for (let index = 0; index < 10; index += 1) {
    seenKeys.push(await withGeminiKey(async (key) => key));
  }
  assert.deepEqual(seenKeys, [
    'main-key', 'numbered-two', 'numbered-three', 'numbered-four', 'numbered-five',
    'numbered-six', 'numbered-seven', 'numbered-ten', 'listed-one', 'listed-two'
  ]);
});

test('rotates through GEMINI_API_KEY and numbered keys 2 through 7 before succeeding', async (t) => {
  const originalEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      name === 'GEMINI_API_KEY' || name === 'GEMINI_API_KEYS' || /^GEMINI_API_KEY_\d+$/.test(name)
    )
  );
  for (const name of Object.keys(process.env)) {
    if (name === 'GEMINI_API_KEYS' || /^GEMINI_API_KEY(?:_\d+)?$/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    GEMINI_API_KEY: 'rotation-key-one',
    GEMINI_API_KEY_2: 'rotation-key-two',
    GEMINI_API_KEY_3: 'rotation-key-three',
    GEMINI_API_KEY_4: 'rotation-key-four',
    GEMINI_API_KEY_5: 'rotation-key-five',
    GEMINI_API_KEY_6: 'rotation-key-six',
    GEMINI_API_KEY_7: 'rotation-key-seven'
  });
  resetGeminiKeyStateForTests();
  t.after(() => {
    for (const name of Object.keys(process.env)) {
      if (name === 'GEMINI_API_KEYS' || /^GEMINI_API_KEY(?:_\d+)?$/.test(name)) delete process.env[name];
    }
    Object.assign(process.env, originalEnvironment);
    resetGeminiKeyStateForTests();
  });

  const seenKeys = [];
  const result = await withGeminiKey(async (key) => {
    seenKeys.push(key);
    if (seenKeys.length < 7) throw Object.assign(new Error('Quota exhausted'), { status: 429 });
    return 'recovered';
  }, undefined, { logFailure: false });

  assert.equal(result, 'recovered');
  assert.deepEqual(seenKeys, [
    'rotation-key-one', 'rotation-key-two', 'rotation-key-three', 'rotation-key-four',
    'rotation-key-five', 'rotation-key-six', 'rotation-key-seven'
  ]);
});

test('withGeminiKey cools down a rate-limited key and uses the next key on later calls', async () => {
  resetGeminiKeyStateForTests();
  const firstSeen = [];
  const first = await withGeminiKey(async (key) => {
    firstSeen.push(key);
    if (key === 'test-key-one') throw Object.assign(new Error('Resource exhausted'), { status: 429 });
    return 'switched';
  });
  assert.equal(first, 'switched');
  assert.deepEqual(firstSeen, ['test-key-one', 'test-key-two']);

  const laterSeen = [];
  const later = await withGeminiKey(async (key) => {
    laterSeen.push(key);
    return 'healthy';
  });
  assert.equal(later, 'healthy');
  assert.deepEqual(laterSeen, ['test-key-two']);
});

test('retries transport failures across every key and then falls back to the next model', async () => {
  resetGeminiKeyStateForTests();
  const calls = [];
  const transportError = Object.assign(
    new Error('Non-retryable exception sending request'),
    { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) }
  );
  const result = await withGeminiModels(['model-a', 'model-b'], async (key, model) => {
    calls.push({ key, model });
    if (model === 'model-a' || key === 'test-key-one') throw transportError;
    return 'recovered';
  });

  assert.equal(result, 'recovered');
  assert.deepEqual(calls, [
    { key: 'test-key-one', model: 'model-a' },
    { key: 'test-key-two', model: 'model-a' },
    { key: 'test-key-one', model: 'model-b' },
    { key: 'test-key-two', model: 'model-b' }
  ]);
});

test('logs Gemini status, code, and cause while redacting query keys and configured secrets', async () => {
  const error = Object.assign(
    new Error('Request URL: https://example.test/generate?key=test-key-one&alt=json'),
    {
      status: 503,
      code: 'UNAVAILABLE',
      cause: Object.assign(new Error('TLS connection reset'), { code: 'ECONNRESET' })
    }
  );

  const details = getGeminiErrorDetails(error);
  assert.equal(details.status, 503);
  assert.equal(details.code, 'UNAVAILABLE');
  assert.equal(details.cause, 'ECONNRESET');
  assert.match(details.message, /key=\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(details), /test-key-one/);

  const logged = [];
  const originalError = console.error;
  console.error = (...values) => logged.push(values);
  try {
    await assert.rejects(withGeminiKey(async () => { throw error; }, 1), /key=\[REDACTED\]/);
  } finally {
    console.error = originalError;
  }
  assert.equal(logged[0][1].status, 503);
  assert.equal(logged[0][1].code, 'UNAVAILABLE');
  assert.equal(logged[0][1].cause, 'ECONNRESET');
  assert.doesNotMatch(JSON.stringify(logged), /test-key-one/);
});

test('withGeminiModels falls back in order while continuing key rotation', async () => {
  resetGeminiKeyStateForTests();
  const calls = [];
  const result = await withGeminiModels(['model-a', 'model-b', 'model-c'], async (key, model) => {
    calls.push({ key, model });
    if (model === 'model-a') throw Object.assign(new Error('Model unavailable'), { status: 404 });
    return model;
  });
  assert.equal(result, 'model-b');
  assert.deepEqual(calls.map(({ model }) => model), ['model-a', 'model-a', 'model-b']);
  assert.notEqual(calls[0].key, calls[1].key);
});
