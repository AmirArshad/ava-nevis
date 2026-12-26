// The list under the first sentence of Settings > Storage & Data: what uses the network, and who can
// read the recordings. index.html does not hold it, and nothing else in the group is moved.

function setupSettingsNetworkNotes() {
  const group = document.getElementById('storage-data-settings');
  const sentence = group && Array.from(group.children)
    .find((child) => child.classList.contains('setting-description'));
  if (!sentence || group.querySelector('.settings-network-notes')) {
    return;
  }

  const list = document.createElement('ul');
  list.className = 'setting-description settings-network-notes';
  const show = (distributionMode) => {
    list.replaceChildren(...window.settingsNetworkNotesHelpers.buildNetworkNotes(distributionMode).map((line) => {
      const item = document.createElement('li');
      item.textContent = line;
      return item;
    }));
  };
  // The direct-build lines stand until main says otherwise.
  show(null);
  sentence.after(list);

  if (typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(show);
  }
}

// Scripts are deferred, so the group is in the page by now.
setupSettingsNetworkNotes();
