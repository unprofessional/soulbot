// Explicit task opt-in; never fall back from ChatGPT plan usage to paid API keys.
// Local model service (Qwen4) is the default provider for summary and translation;
// CHATGPT_TASKS opt-in overrides it per task.
function usesChatGpt(task) {
    return ['summary', 'chat', 'translation'].includes(task)
        && (process.env.CHATGPT_TASKS || '').split(',').map(value => value.trim()).includes(task);
}

// Model-service-backed tasks default to the local service unless explicitly
// opted into ChatGPT plan routing for the same task, or the model service is
// disabled via MODEL_SERVICE_ENABLED=false.
function usesModelService(task) {
    return ['summary', 'translation'].includes(task)
        && !usesChatGpt(task)
        && process.env.MODEL_SERVICE_ENABLED !== 'false';
}

module.exports = { usesChatGpt, usesModelService };