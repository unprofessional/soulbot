const { usesChatGpt, usesModelService } = require('../features/openai/routing');

const originalEnv = { ...process.env };

beforeEach(() => {
    delete process.env.CHATGPT_TASKS;
    delete process.env.MODEL_SERVICE_ENABLED;
});

afterEach(() => {
    process.env = { ...originalEnv };
});

test('summary and translation default to the model service; other tasks never do', () => {
    expect(usesModelService('summary')).toBe(true);
    expect(usesModelService('translation')).toBe(true);
    expect(usesModelService('chat')).toBe(false);
    expect(usesModelService('vision')).toBe(false);
    expect(usesModelService()).toBe(false);
});

test('ChatGPT opt-in takes precedence per task without affecting the other task', () => {
    process.env.CHATGPT_TASKS = 'summary';
    expect(usesChatGpt('summary')).toBe(true);
    expect(usesModelService('summary')).toBe(false);
    expect(usesModelService('translation')).toBe(true);
});

test('MODEL_SERVICE_ENABLED=false disables the model service for both tasks', () => {
    process.env.MODEL_SERVICE_ENABLED = 'false';
    expect(usesModelService('summary')).toBe(false);
    expect(usesModelService('translation')).toBe(false);
});

test('MODEL_SERVICE_ENABLED=true is an explicit enable, not a disable', () => {
    process.env.MODEL_SERVICE_ENABLED = 'true';
    expect(usesModelService('summary')).toBe(true);
    expect(usesModelService('translation')).toBe(true);
});

test('ChatGPT opt-in still wins when the model service is disabled', () => {
    process.env.MODEL_SERVICE_ENABLED = 'false';
    process.env.CHATGPT_TASKS = 'translation';
    expect(usesChatGpt('translation')).toBe(true);
    expect(usesModelService('translation')).toBe(false);
});
