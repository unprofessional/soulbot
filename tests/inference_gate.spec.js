const {
    isGeneralLlmInferenceEnabled,
    assertGeneralLlmInferenceEnabled,
    LlmInferenceDisabledError,
} = require('../features/ollama/inference_gate');

const originalEnv = { ...process.env };

beforeEach(() => {
    delete process.env.CHATGPT_TASKS;
    delete process.env.MODEL_SERVICE_ENABLED;
    process.env.GENERAL_LLM_INFERENCE_ENABLED = 'false';
});

afterEach(() => {
    process.env = { ...originalEnv };
});

test('model-service summary and translation are admitted under the shipped disabled-by-default config', () => {
    expect(isGeneralLlmInferenceEnabled('summary')).toBe(true);
    expect(isGeneralLlmInferenceEnabled('translation')).toBe(true);
});

test('legacy GPU paths stay disabled under the shipped config', () => {
    expect(isGeneralLlmInferenceEnabled('chat')).toBe(false);
    expect(isGeneralLlmInferenceEnabled('vision')).toBe(false);
    expect(isGeneralLlmInferenceEnabled()).toBe(false);
    expect(() => assertGeneralLlmInferenceEnabled('chat')).toThrow(LlmInferenceDisabledError);
});

test('MODEL_SERVICE_ENABLED=false restores legacy gating: disabled unless GENERAL_LLM_INFERENCE_ENABLED=true', () => {
    process.env.MODEL_SERVICE_ENABLED = 'false';
    expect(isGeneralLlmInferenceEnabled('summary')).toBe(false);
    expect(isGeneralLlmInferenceEnabled('translation')).toBe(false);
    process.env.GENERAL_LLM_INFERENCE_ENABLED = 'true';
    expect(isGeneralLlmInferenceEnabled('summary')).toBe(true);
    expect(isGeneralLlmInferenceEnabled('translation')).toBe(true);
    expect(isGeneralLlmInferenceEnabled('chat')).toBe(true);
});

test('ChatGPT opt-in admits a task even with the model service and legacy inference disabled', () => {
    process.env.MODEL_SERVICE_ENABLED = 'false';
    process.env.CHATGPT_TASKS = 'summary';
    expect(isGeneralLlmInferenceEnabled('summary')).toBe(true);
    expect(isGeneralLlmInferenceEnabled('translation')).toBe(false);
});

test('GENERAL_LLM_INFERENCE_ENABLED=true admits every legacy task', () => {
    process.env.GENERAL_LLM_INFERENCE_ENABLED = 'true';
    expect(isGeneralLlmInferenceEnabled('chat')).toBe(true);
    expect(isGeneralLlmInferenceEnabled('vision')).toBe(true);
    expect(isGeneralLlmInferenceEnabled()).toBe(true);
});
