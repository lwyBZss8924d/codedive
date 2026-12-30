import protocol from "./protocol.json";

const caps = protocol.caps_per_attempt_including_all_descendants;
export const LIMITS = Object.freeze({ timeMs: caps.timeMs, tokens: caps.tokens, costMicros: caps.costMicros });

export interface Tariff {
    model: string;
    maxInputTokens: number;
    maxOutputTokens?: number;
    inputBytesPerToken?: number;
    inputMicrosPerMillion: number;
    cachedMicrosPerMillion: number;
    cacheWriteMicrosPerMillion?: number;
    outputMicrosPerMillion: number;
}

export function sha256(bytes: string | Uint8Array): string {
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function integer(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new Error("invalid meter integer");
    }
    return value;
}

export function normalized(tariff: Tariff) {
    if (!tariff || typeof tariff !== "object" || Array.isArray(tariff)) throw new Error("invalid relay tariff");
    const { model, maxInputTokens, maxOutputTokens = protocol.controller.maxOutputTokens,
        inputBytesPerToken = protocol.controller.inputBytesPerToken, inputMicrosPerMillion,
        cachedMicrosPerMillion, cacheWriteMicrosPerMillion = inputMicrosPerMillion, outputMicrosPerMillion } = tariff;
    if (typeof model !== "string" || !model.trim() || !integer(maxInputTokens) || !integer(maxOutputTokens) ||
        inputBytesPerToken !== 1) {
        throw new Error("invalid model bounds");
    }
    return Object.freeze({ model, maxInputTokens, maxOutputTokens, inputBytesPerToken,
        inputMicrosPerMillion: integer(inputMicrosPerMillion), cachedMicrosPerMillion: integer(cachedMicrosPerMillion),
        cacheWriteMicrosPerMillion: integer(cacheWriteMicrosPerMillion), outputMicrosPerMillion: integer(outputMicrosPerMillion) });
}

export function policySha256(tariff: Tariff): string {
    return sha256(JSON.stringify(["codedive.relay.v2", protocol.revision, LIMITS, "ceil-per-call", normalized(tariff)]));
}

export function price(t: Required<Tariff>, input: number, cached: number, written: number, output: number): number {
    const charge = BigInt(input - cached - written) * BigInt(t.inputMicrosPerMillion) +
        BigInt(cached) * BigInt(t.cachedMicrosPerMillion) + BigInt(written) * BigInt(t.cacheWriteMicrosPerMillion) +
        BigInt(output) * BigInt(t.outputMicrosPerMillion);
    return integer(Number((charge + 999_999n) / 1_000_000n));
}

export function reservation(tariff: Required<Tariff>, requestBytes: number, outputLimit: number) {
    if (!integer(requestBytes) || !integer(outputLimit) || outputLimit > tariff.maxOutputTokens) {
        throw new Error("invalid reservation bounds");
    }
    const input = Math.min(tariff.maxInputTokens, requestBytes);
    const worst = { ...tariff, inputMicrosPerMillion: Math.max(tariff.inputMicrosPerMillion,
        tariff.cachedMicrosPerMillion, tariff.cacheWriteMicrosPerMillion) };
    return { input, cost: price(worst, input, 0, 0, outputLimit) };
}
