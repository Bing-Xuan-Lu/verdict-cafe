const statusTimer = setInterval(renderMeetingStatus, 1000);
restoreControls();
connect();
loadMembers().catch(showError);
Promise.all([loadEngines(), loadProjects()]).then(() => { renderProjectOptions(); refreshJoin(); return loadMcp(); }).catch(showError);
if (!localStorage.getItem(TOUR_KEY)) startTour();
