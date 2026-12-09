// features/model_service/inference.js
// OpenAI-compatible client for the local model service (llama.cpp / Qwen4).

const MODEL_SERVICE_URL = process.env.MODEL_SERVICE_URL || 'http://127.0.0.1:8899/v1';
const MODEL_SERVICE_MODEL = process.env.MODEL_SERVICE_MODEL || 'qwen4';
const MODEL_SERVICE_TIMEOUT_MS = Number(process.env.MODEL_SERVICE_TIMEOUT_MS || 120000);

function buildMessages(prompt, instructions) {
    const messages = [];
    if (instructions) messages.push({ role: 'system', content: instructions });
    messages.push({ role: 'user', content: prompt });
    return messages;
}

function modelForTask(task) {
    return process.env[`MODEL_SERVICE_${String(task || '').toUpperCase()}_MODEL`] || MODEL_SERVICE_MODEL;
}

async function generateText(prompt, task, { instructions, temperature = 0, maxTokens } = {}) {
    const requestBody = {
        model: modelForTask(task),
        messages: buildMessages(prompt, instructions),
        temperature,
        stream: false,
        // The service runs with reasoning enabled by default; summary/translate
        // are mechanical tasks, so disable thinking to keep latency low.
        chat_template_kwargs: { enable_thinking: false },
    };
    if (Number.isFinite(maxTokens)) requestBody.max_tokens = maxTokens;

    const response = await fetch(`${MODEL_SERVICE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(MODEL_SERVICE_TIMEOUT_MS),
    });

    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`Model service request failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`);
    }

    const data = await response.json();
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
        throw new Error('Model service returned no content.');
    }
    return content;
}

module.exports = { generateText, modelForTask, MODEL_SERVICE_URL, MODEL_SERVICE_MODEL };