import { redactSecrets } from "@oh-my-pi/pi-utils";
import { redactUrlForLog } from "./redact-url";

/** Redact each URL token before redacting the remaining HTTP error text. */
export function redactMcpErrorText(value: string): string {
	return redactSecrets(value.replace(/https?:\/\/[^\s<>"']+/gi, redactUrlForLog));
}

export function throwIfAbortError(error: unknown): void {
	if (error instanceof Error && error.name === "AbortError") throw error;
}
