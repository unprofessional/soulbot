const clientPath = require.resolve('../features/model_service/inference.js');

function loadClient(env = {}) {
    jest.resetModules();
    delete process.env.MODEL_SERVICE_URL;
    delete process.env.MODEL_SERVICE_MODEL;
    delete process.env.MODEL_SERVICE_TIMEOUT_MS;
    delete process.env.MODEL_SERVICE_TRANSLATION_MODEL;
    delete process.env.MODEL_SERVICE_SUMMARY_MODEL;
    Object.assign(process.env, env);
    delete require.cache[clientPath];
    // Per-task model overrides are read at call time, so the env stays set for
    // the test body; afterEach restores the original environment.
    return require('../features/model_service/inference.js');
}

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

beforeEach(() => {
    global.fetch = jest.fn();
});

afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
});

function okResponse(content, extra = {}) {
    return {
        ok: true,
        json: async () => ({ choices: [{ message: { content, ...extra } }] }),
    };
}

test('posts an OpenAI chat-completions request to the default local endpoint with thinking disabled', async () => {
    const { generateText } = loadClient();
    global.fetch.mockResolvedValue(okResponse('summary text'));

    await expect(generateText('summarize this', 'summary')).resolves.toBe('summary text');

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8899/v1/chat/completions');
    expect(options.method).toBe('POST');
    expect(options.headers['Content-Type']).toBe('application/json');
    expect(options.signal).toBeDefined();
    const body = JSON.parse(options.body);
    expect(body).toEqual({
        model: 'qwen4',
        messages: [{ role: 'user', content: 'summarize this' }],
        temperature: 0,
        stream: false,
        chat_template_kwargs: { enable_thinking: false },
    });
});

test('instructions become a leading system message and maxTokens is sent when finite', async () => {
    const { generateText } = loadClient();
    global.fetch.mockResolvedValue(okResponse('clean text'));

    await generateText('rewrite this', 'translation', { instructions: 'be nice', maxTokens: 256 });

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.messages).toEqual([
        { role: 'system', content: 'be nice' },
        { role: 'user', content: 'rewrite this' },
    ]);
    expect(body.max_tokens).toBe(256);
});

test('per-task model override and MODEL_SERVICE_URL are honored', async () => {
    const { generateText } = loadClient({
        MODEL_SERVICE_URL: 'http://192.168.7.210:8899/v1',
        MODEL_SERVICE_TRANSLATION_MODEL: 'qwen-translate',
    });
    global.fetch.mockResolvedValue(okResponse('translated'));

    await generateText('hola', 'translation');

    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('http://192.168.7.210:8899/v1/chat/completions');
    expect(JSON.parse(options.body).model).toBe('qwen-translate');
});

test('modelForTask resolves the same override used in the request', () => {
    const { modelForTask } = loadClient({ MODEL_SERVICE_SUMMARY_MODEL: 'qwen-summary' });
    expect(modelForTask('summary')).toBe('qwen-summary');
    expect(modelForTask('translation')).toBe('qwen4');
    expect(modelForTask()).toBe('qwen4');
});

test('returns message.content and ignores reasoning_content', async () => {
    const { generateText } = loadClient();
    global.fetch.mockResolvedValue(okResponse('final answer', { reasoning_content: 'secret chain of thought' }));

    await expect(generateText('q', 'summary')).resolves.toBe('final answer');
});

test('HTTP failure propagates without fallback or retry', async () => {
    const { generateText } = loadClient();
    global.fetch.mockResolvedValue({ ok: false, status: 503, text: async () => 'model loading' });

    await expect(generateText('q', 'summary')).rejects.toThrow('Model service request failed (HTTP 503): model loading');
    expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('empty or whitespace content is rejected', async () => {
    const { generateText } = loadClient();
    global.fetch.mockResolvedValue(okResponse('   '));
    await expect(generateText('q', 'summary')).rejects.toThrow('Model service returned no content.');

    global.fetch.mockResolvedValue({ ok: true, json: async () => ({ choices: [] }) });
    await expect(generateText('q', 'summary')).rejects.toThrow('Model service returned no content.');
});

test('network errors propagate to the caller', async () => {
    const { generateText } = loadClient();
    global.fetch.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(generateText('q', 'summary')).rejects.toThrow('ECONNREFUSED');
    expect(global.fetch).toHaveBeenCalledTimes(1);
});
