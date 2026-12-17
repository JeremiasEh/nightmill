const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dateTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });
const time = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium" });
const count = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export const formatCost = (microUsd: number) => {
  if (microUsd > 0 && microUsd < 10_000) return "< $0.01";
  return usd.format(microUsd / 1e6);
};
export const formatDateTime = (iso: string) => dateTime.format(new Date(iso));
export const formatTime = (iso: string) => time.format(new Date(iso));
export const formatCount = (value: number) => count.format(value);
const size = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
/** `512 B`, `68 KB`, `1.2 GB`: in powers of 1024, as `du -h` does. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${size.format(unit === 0 ? value : value < 10 ? value : Math.round(value))} ${units[unit]}`;
}

/** Two units at most: `42s`, `7m 5s`, `3h 10m`, `2d 4h`. */
export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatAge(iso: string, now: number): string {
  const age = now - Date.parse(iso);
  if (age < 60_000) return "just now";
  return `${formatDuration(age).split(" ")[0]} ago`;
}
