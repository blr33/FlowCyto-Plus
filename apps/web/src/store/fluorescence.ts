/**
 * Fluorescence area channels (APC-A, FITC-A, ...): everything except scatter, time and similar,
 * keeping the "-A" (area) channel when the file also records height or width.
 */
export function fluorescenceAreaChannels(channels: readonly { name: string; isScatterOrTime: boolean }[]): string[] {
  const fl = channels.filter(
    (ch) =>
      !ch.isScatterOrTime &&
      !/^(?:FSC|SSC|FS|SS|Time|Event|Width|SampleID|HDR|Flow ?rate)/i.test(ch.name.trim()),
  );
  const areas = fl.filter((ch) => /-A$/i.test(ch.name));
  return (areas.length ? areas : fl.filter((ch) => !/-[HW]$/i.test(ch.name))).map((ch) => ch.name);
}
