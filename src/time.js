const FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function formatShanghai(unixSeconds) {
  if (unixSeconds == null || !Number.isFinite(Number(unixSeconds))) return null;
  const parts = FORMAT.formatToParts(new Date(Number(unixSeconds) * 1000));
  const get = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

export function formatShanghaiNow() {
  return formatShanghai(Date.now() / 1000);
}
