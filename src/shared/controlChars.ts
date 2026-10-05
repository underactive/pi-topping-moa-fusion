/**
 * C0 control characters except \t, \n, and \r, plus DEL. Same class the
 * transcript renderer strips for display; also unsafe to quote into a
 * subprocess argv entry (a NUL makes spawn throw before execve).
 */
const CONTROL_CHARACTERS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripControlCharacters(text: string): string {
	return text.replace(CONTROL_CHARACTERS, "");
}
