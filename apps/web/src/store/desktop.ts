export type OpenedFile = { path: string; name: string };
export async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!window.__TAURI__) throw Error('Desktop command unavailable');
  return (await window.__TAURI__.core.invoke(command, args)) as T;
}
export async function openedFile({ name, path }: OpenedFile) {
  const bytes = await invoke<number[] | ArrayBuffer>('read_opened_file', { path });
  return { name, bytes: new Uint8Array(bytes) };
}
export function watchFiles(load: (entries: OpenedFile[]) => void, warn: (message: string) => void) {
  const native = window.__TAURI__!;
  let disposed = false,
    stop: (() => void) | undefined,
    timer = 0;
  const pending = new Map<string, OpenedFile>();
  const queue = (entries: OpenedFile[]) => {
    for (const entry of entries) pending.set(entry.path, entry);
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (!disposed && pending.size) load([...pending.values()]);
      pending.clear();
    }, 100);
  };
  void (async () => {
    if (native.event)
      stop = await native.event.listen<OpenedFile>('flowcyto:open-file', ({ payload }) => queue([payload]));
    if (disposed) {
      stop?.();
      return;
    }
    queue((await invoke<OpenedFile[]>('get_opened_files')) ?? []);
  })().catch((e) => warn(String(e)));
  return () => {
    disposed = true;
    stop?.();
    clearTimeout(timer);
  };
}
