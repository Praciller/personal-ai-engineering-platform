import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const model = 'gemini-3.5-flash-lite';
const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const incident = {
  failedChecks: [{ name: 'duplicate order IDs', count: 18 }, { name: 'stale records', count: 13 }],
  context: 'Synthetic orders ingestion incident. A downstream reporting refresh is pending.'
};
const textResult = field => ({
  type: 'object',
  properties: { [field]: { type: 'string' } },
  required: [field]
});

async function runWorker({ name, instruction, input, field, key, client, requestId }) {
  const start = performance.now();
  const request = () => client(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(35_000),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ text: instruction + '\n' + JSON.stringify(input) }] }],
      generationConfig: {
        maxOutputTokens: 1024,
        responseMimeType: 'application/json',
        responseJsonSchema: textResult(field)
      }
    })
  }).catch(error => {
    throw new Error(`${name} could not reach Gemini: ${error.name}.`);
  });

  let response = await request();
  if (response.status === 503) {
    await response.body?.cancel();
    console.warn(JSON.stringify({ severity: 'WARNING', requestId, worker: name, model, status: 503, retry: 1 }));
    await delay(1_000);
    response = await request();
  }

  if (!response.ok) throw new Error(`${name} received HTTP ${response.status} from Gemini.`);
  const body = await response.json();
  const candidate = body.candidates?.[0];
  if (candidate?.finishReason !== 'STOP') throw new Error(`${name} did not finish (${candidate?.finishReason ?? 'no candidate'}).`);
  const content = candidate.content?.parts?.find(part => part.text && !part.thought)?.text;
  let result;
  try {
    result = JSON.parse(content)?.[field];
  } catch {
    throw new Error(`${name} received invalid JSON.`);
  }
  if (typeof result !== 'string' || !result.trim()) throw new Error(`${name} received an empty result.`);
  console.log(JSON.stringify({
    severity: 'INFO', requestId, worker: name, model, durationMs: Math.round(performance.now() - start)
  }));
  return result;
}

export async function main(key = process.env.GEMINI_API_KEY, client = fetch) {
  if (!key) {
    console.error('Set GEMINI_API_KEY from the dedicated unbilled AI Studio project.');
    return 1;
  }
  const requestId = randomUUID();
  try {
    const common = { key, client, requestId };
    const assessment = await runWorker({
      ...common,
      name: 'triage',
      instruction: 'Summarize the synthetic incident in one sentence without inventing facts.',
      input: incident,
      field: 'assessment'
    });
    const recommendation = await runWorker({
      ...common,
      name: 'review',
      instruction: 'Recommend one safe manual next action based on the original facts and assessment.',
      input: { incident, assessment },
      field: 'recommendation'
    });
    console.log(JSON.stringify({ severity: 'INFO', requestId, message: 'Review completed', recommendation }));
    return 0;
  } catch (error) {
    console.error(JSON.stringify({ severity: 'ERROR', requestId, message: error.message }));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
