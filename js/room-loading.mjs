export async function loadRoomContent({
  loadMessages,
  loadAdminPanel,
  isCurrent,
  onMessages,
  onError
}) {
  const adminPanelPromise = Promise.resolve()
    .then(loadAdminPanel)
    .then(() => null, error => error);
  let messageError = null;

  try {
    const messages = await loadMessages();
    if (isCurrent()) onMessages(messages);
  } catch (error) {
    messageError = error;
  }

  const adminPanelError = await adminPanelPromise;
  if (!isCurrent() || (!messageError && !adminPanelError)) return;
  onError({ messageError, adminPanelError });
}
