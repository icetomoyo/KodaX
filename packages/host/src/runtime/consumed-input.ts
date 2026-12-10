import { type KodaXMessage } from '@kodax-ai/coding';

/** A canonical user message consumes its head input and every input merged into its batch. */
export function messageConsumesInput(message: KodaXMessage, inputId: string): boolean {
  return message.role === 'user' && (message.inputId === inputId || message.inputIds?.includes(inputId) === true);
}
