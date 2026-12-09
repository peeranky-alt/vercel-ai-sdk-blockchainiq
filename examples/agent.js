// Full agent loop: a model decides when to buy Blockchain IQ data.
// Needs a provider package + key, e.g.:
//   npm install @ai-sdk/openai
//   OPENAI_API_KEY=... BLOCKCHAINIQ_PRIVATE_KEY=0x... node examples/agent.js
import { generateText, isStepCount } from "ai";
import { blockchainIQTools } from "../src/index.js";

let openai;
try {
  ({ openai } = await import("@ai-sdk/openai"));
} catch {
  console.error("Install a provider first: npm install @ai-sdk/openai (and set OPENAI_API_KEY).");
  process.exit(1);
}

const { text, steps } = await generateText({
  model: openai("gpt-4o-mini"),
  tools: blockchainIQTools,
  stopWhen: isStepCount(5),
  prompt:
    "I'm thinking of trading today. Check the market context first, and only " +
    "if it looks calm, research bitcoin. Give me the verdict and the reasons.",
});

for (const step of steps) {
  for (const call of step.toolCalls ?? []) {
    console.log(`tool call: ${call.toolName} ${JSON.stringify(call.input)}`);
  }
}
console.log("\n" + text);
