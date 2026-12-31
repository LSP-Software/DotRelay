"use client";

import {
  type ChangeEvent,
  type ClipboardEvent,
  type ComponentProps,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

// What a masked, non-empty Value shows while nobody is editing it. A
// password input draws one dot per character, which would give away the
// Value's length, so a fixed run of dots covers it instead.
const FIXED_MASK = "••••••••••••";

const LINE_BREAK = /[\r\n]/;
const MAX_ROWS = 10;

// A Value input that never puts the Value into the document. React mirrors a
// controlled input's `value` into the HTML attribute, where page capture,
// "save page" and CSS attribute selectors can read a masked secret before
// anyone reveals it. This input is uncontrolled as far as React's markup is
// concerned: the Value is assigned to the live element's `value` property
// after mount and whenever it changes, and typing still reports through
// onValueChange. A `masked` input hides its own text behind a fixed-length
// mask until it is focused for editing.
//
// An <input> drops line breaks, so a Value that has them, such as a PEM key,
// is edited in a textarea once revealed. A password field can't hold it
// either, so while hidden it stays covered and read-only.
export const SecretValueInput = ({
  value,
  masked,
  className,
  onValueChange,
  readOnly,
  type,
  ...props
}: Pick<
  ComponentProps<"input">,
  | "aria-describedby"
  | "autoCapitalize"
  | "autoComplete"
  | "autoCorrect"
  | "className"
  | "disabled"
  | "id"
  | "placeholder"
  | "readOnly"
  | "spellCheck"
  | "type"
> & {
  readonly value: string;
  readonly masked?: boolean;
  readonly onValueChange: (value: string) => void;
}) => {
  const ref = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const caret = useRef<number | null>(null);
  const [focused, setFocused] = useState(false);
  const multiline = LINE_BREAK.test(value);
  const asTextarea = multiline && type !== "password";
  const locked = multiline && type === "password";
  // Runs after every render, not only when `value` changes: the editor can
  // refuse an edit and keep the Value, and the field must show that Value.
  // A textarea reports a CRLF as \n.
  const [, resync] = useReducer((count: number) => count + 1, 0);
  useLayoutEffect(() => {
    const input = ref.current;
    const shown = asTextarea ? value.replace(/\r\n?/g, "\n") : value;
    if (input && input.value !== shown) input.value = shown;
  });
  // Gaining or losing the last line break swaps the element, so the caret
  // moves to the new one instead of dropping the user's next keystrokes.
  useLayoutEffect(() => {
    const input = ref.current;
    if (!focused || !input || document.activeElement === input) return;
    input.focus();
    if (caret.current !== null)
      input.setSelectionRange(caret.current, caret.current);
  }, [focused, asTextarea]);
  const covered = locked || (masked === true && !focused && value.length > 0);
  const change = (
    event: ChangeEvent<HTMLInputElement> | ChangeEvent<HTMLTextAreaElement>,
  ) => {
    const next = event.target.value;
    caret.current = event.target.selectionStart;
    // A textarea reports every line break as \n; a CRLF Value stays CRLF.
    onValueChange(
      value.includes("\r\n") ? next.replaceAll("\n", "\r\n") : next,
    );
    resync();
  };
  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData
      .getData("text/plain")
      .replace(/\r\n?/g, "\n");
    // A line copied with its line break is still one line. The browser
    // drops the break, as it does for any input.
    if (readOnly || locked || !LINE_BREAK.test(text.trim())) return;
    event.preventDefault();
    const input = event.currentTarget;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    caret.current = start + text.length;
    onValueChange(input.value.slice(0, start) + text + input.value.slice(end));
  };
  const attach = (element: HTMLInputElement | HTMLTextAreaElement | null) => {
    ref.current = element;
  };
  const focusProps = {
    onBlur: () => setFocused(false),
    onFocus: () => setFocused(true),
  };
  // One wrapper whether or not the input is masked right now, so revealing a
  // one-line Value never remounts it and loses its text.
  return (
    <span className="relative flex min-w-0 flex-1">
      {asTextarea ? (
        <textarea
          {...props}
          {...focusProps}
          className={cn(
            "w-full min-w-0 resize-y rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-input/30",
            className,
            "h-auto",
          )}
          onChange={change}
          readOnly={readOnly}
          ref={attach}
          rows={Math.min(value.split("\n").length, MAX_ROWS)}
        />
      ) : (
        <Input
          {...props}
          {...focusProps}
          className={cn(className, covered && "text-transparent")}
          onChange={change}
          onPaste={paste}
          readOnly={readOnly || locked}
          ref={attach}
          type={type}
        />
      )}
      {covered ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center gap-2 font-mono text-[13px] tracking-wider text-foreground"
        >
          {FIXED_MASK}
          {locked && !readOnly ? (
            <span className="font-sans text-xs tracking-normal text-muted-foreground">
              Several lines. Show to edit.
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
};
