export async function* readSSEStream(response: Response) {
  if (!response.body) throw new Error("ReadableStream not available");

  let buffer = "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    if (done) break;

    let eventBoundary = buffer.indexOf("\n\n");
    while (eventBoundary !== -1) {
      const event = buffer.slice(0, eventBoundary);
      buffer = buffer.slice(eventBoundary + 2);

      yield processEvent(event);
      eventBoundary = buffer.indexOf("\n\n");
    }
  }

  // Emit a final event the upstream left unterminated before closing.
  if (buffer.trim().length > 0) yield processEvent(buffer);
}

function parseSseField(line: string): { name: string; value: string } | null {
  const colonIdx = line.indexOf(":");
  if (colonIdx === -1) return null;
  return { name: line.slice(0, colonIdx), value: line.slice(colonIdx + 1).trim() };
}

function processEvent(event: string): { eventType: string, id?: string, data: string } {
  let data = "";
  let eventType = "message";
  let id: string | undefined;

  for (const line of event.split("\n")) {
    const field = parseSseField(line);
    if (!field) continue;
    if (field.name === "data") data += field.value + "\n";
    else if (field.name === "event") eventType = field.value;
    else if (field.name === "id") id = field.value;
  }

  return { eventType, id, data: data.trim() };
}
