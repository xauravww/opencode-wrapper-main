import { Transform } from 'stream';
import { RequestLog, queueRequestLog } from '../db/mongo.js';
import { calculateCost } from './pricing.js';

/**
 * Normalize a streamed chat.completion.chunk to OpenAI wire shape.
 * Some gateways (e.g. Gemini via freemodels) omit tool_calls[].index and add
 * non-standard fields like extra_content, which strict clients reject.
 */
function normalizeChunk(obj) {
    if (!obj || !Array.isArray(obj.choices)) return;
    if (!obj.object) obj.object = 'chat.completion.chunk';
    for (const choice of obj.choices) {
        if (choice && choice.delta && typeof choice.delta === 'object') {
            delete choice.delta.extra_content;
        }
        if (choice && choice.delta && Array.isArray(choice.delta.tool_calls)) {
            choice.delta.tool_calls.forEach((tc, i) => {
                if (!tc || typeof tc !== 'object') return;
                if (typeof tc.index !== 'number') tc.index = i;
                if (!tc.type) tc.type = 'function';
                delete tc.extra_content;
                if (tc.function && typeof tc.function === 'object') {
                    delete tc.function.extra_content;
                }
            });
        }
        if (choice && choice.message && Array.isArray(choice.message.tool_calls)) {
            choice.message.tool_calls.forEach((tc) => {
                if (!tc || typeof tc !== 'object') return;
                if (!tc.type) tc.type = 'function';
                delete tc.extra_content;
            });
        }
        if (choice && typeof choice === 'object') delete choice.extra_content;
    }
}

/**
 * Pipes a provider's SSE response to the client response (res),
 * normalizing each data chunk to OpenAI shape while parsing for usage.
 * Logs the request details to MongoDB once the stream ends.
 *
 * @param {Object} response - The provider's response object (node-fetch/Response).
 * @param {Object} res - The Express response object to pipe to.
 * @param {Object} logData - Object containing metadata for logging (wrapperKeyId, provider, model, ip, startTime).
 */
export function trackStreamAndLog(response, res, logData) {
    let usage = { prompt_tokens: 0, completion_tokens: 0 };
    let buffer = '';

    const transformer = new Transform({
        transform(chunk, encoding, callback) {
            buffer += chunk.toString();

            const lines = buffer.split('\n');
            // Keep the last partial line in the buffer
            buffer = lines.pop();

            for (const line of lines) {
                if (line.startsWith('data:')) {
                    const content = line.slice(5).trim();

                    if (content === '[DONE]') {
                        this.push(line + '\n');
                        continue;
                    }

                    let parsed;
                    try {
                        parsed = JSON.parse(content);
                    } catch (e) {
                        // Not JSON (or partial) - forward untouched
                        this.push(line + '\n');
                        continue;
                    }

                    // Capture usage if present
                    if (parsed && parsed.usage) {
                        usage = parsed.usage;
                    }

                    normalizeChunk(parsed);
                    this.push('data: ' + JSON.stringify(parsed) + '\n');
                } else {
                    this.push(line + '\n');
                }
            }
            callback();
        },
        flush(callback) {
            if (buffer) this.push(buffer);
            callback();
        }
    });

    // Handle stream completion
    transformer.on('end', async () => {
        // Write log to MongoDB
        try {
            const { provider, model } = logData;

            const pTokens = usage.prompt_tokens || 0;
            const cTokens = usage.completion_tokens || 0;
            const finalCost = await calculateCost(usage, provider, model);

            queueRequestLog({
                wrapper_key_id: logData.wrapperKeyId,
                provider: logData.provider,
                model: logData.model,
                prompt_tokens: pTokens,
                completion_tokens: cTokens,
                latency_ms: Date.now() - logData.startTime,
                status_code: 200,
                cost_usd: finalCost
            });

            console.log(`✅ Streamed response logged for ${provider}: ${pTokens}/${cTokens} tokens.`);
        } catch (err) {
            console.error('❌ Failed to log streamed request:', err);
        }
    });

    // Pipeline: Provider Response -> Transformer -> Client Response
    response.body.pipe(transformer).pipe(res);

    // Handle errors
    response.body.on('error', (err) => {
        console.error('Stream body error:', err);
        res.end();
    });
}
