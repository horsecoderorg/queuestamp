export function queueAge(timestamp, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - Number(timestamp) * 1000) / 60000);
  if (minutes < 1) return "Queued just now";
  if (minutes < 60) return `Queued ${minutes}m ago`;
  if (minutes < 1440) return `Queued ${Math.floor(minutes / 60)}h ago`;
  return `Queued ${Math.floor(minutes / 1440)}d ago`;
}

export function xEvidenceLabel(view) {
  if (view.parentReview) return "Reply parent unconfirmed on X";
  if (view.matchedX) return "Verified on X";
  if (view.xChecked) return "No match on X";
  if (view.attempted) return "Needs X verification";
  return "";
}
