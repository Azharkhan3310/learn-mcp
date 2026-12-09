// Shared shapes for tool errors. A tool never throws to report a problem the
// model can do something about: it returns isError with a message that says
// what went wrong and what to do next, so the model can recover on its own.

export type ToolError = {
  isError: true;
  content: [{ type: "text"; text: string }];
};

export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

// For a KV call that failed (a network or platform error, not a bad input).
// The details go to Workers Logs for you; the model gets a plain next step,
// never a stack trace or an internal error message.
export function storageError(tool: string, error: unknown, nextStep: string): ToolError {
  console.error(JSON.stringify({ tool, event: "storage_error", message: String(error) }));
  return toolError(`The note storage didn't respond, so ${tool} couldn't finish. ${nextStep}`);
}
