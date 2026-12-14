const tabList = document.querySelector(".workflow-tabs");
const tabs = [...tabList.querySelectorAll("[role='tab']")];
const selectionKey = "queueStampWorkflow";

function selectTab(selected) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden = !active;
  }
  localStorage.setItem(selectionKey, selected.id);
}

for (const tab of tabs) {
  tab.addEventListener("click", () => selectTab(tab));
}

tabList.addEventListener("keydown", (event) => {
  const index = tabs.indexOf(event.target);
  if (index < 0) return;
  let next;
  switch (event.key) {
    case "ArrowLeft":
      next = (index + tabs.length - 1) % tabs.length;
      break;
    case "ArrowRight":
      next = (index + 1) % tabs.length;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = tabs.length - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  selectTab(tabs[next]);
  tabs[next].focus();
});

selectTab(tabs.find((tab) => tab.id === localStorage.getItem(selectionKey)) ?? tabs[0]);
