import {fetchExport, origin} from "./gamesheet.mjs";
const form = document.querySelector("form"), status = document.querySelector('[role="status"]');
form.addEventListener("submit", async event => {
  event.preventDefault();
  const id = form.querySelector("input").value, button = form.querySelector("button");
  if (button.disabled || !/^[1-9]\d{0,9}$/.test(id)) return;
  button.disabled = true;
  try {
    if (!await chrome.permissions.request({origins:[origin + "/*"]})) {
      status.textContent = "GameSheet access was declined."; return;
    }
    const data = await fetchExport(id);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data)], {type:"application/json"}));
    link.download = "gamesheet-" + id + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    status.textContent = "Download requested.";
  } catch {
    status.textContent = "Export stopped. Check the season ID and public schedule availability.";
  } finally { button.disabled = false; }
});
