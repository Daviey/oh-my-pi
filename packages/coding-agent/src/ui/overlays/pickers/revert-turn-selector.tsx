/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/revert` turn picker: every user turn of the active path, newest first, so
 * the operator can rewind the context to just before the picked turn (files
 * untouched).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { SelectSheet } from "./select-sheet";

export interface RevertTurn {
	readonly entryId: string;
	readonly timestamp: string;
	readonly preview: string;
}

export interface RevertTurnSelectorProps {
	readonly turns: readonly RevertTurn[];
	onSelect(entryId: string): void;
	onCancel(): void;
}

export function RevertTurnSelector(props: RevertTurnSelectorProps): JSXNode {
	const items: TspPickerItem[] = [...props.turns].reverse().map(turn => ({
		id: turn.entryId,
		label: turn.preview,
		detail: new Date(turn.timestamp).toLocaleString(),
	}));
	return (
		<SelectSheet
			title="Revert to a user turn"
			subtitle="Drop later turns from context — files untouched"
			icon="history"
			noun="turns"
			items={items}
			empty="No user turns to revert to"
			onPick={id => props.onSelect(id)}
			onCancel={props.onCancel}
		/>
	);
}
