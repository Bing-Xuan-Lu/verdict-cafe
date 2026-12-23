const statusTimer = setInterval(() => { renderMeetingStatus(); tickSeats(); renderPermHandler(); }, 1000);
restoreControls();
connect();
loadRoster().catch(showError);
Promise.all([loadEngines(), loadProjects()]).then(() => { renderProjects(); refreshJoin(); return loadMcp(); }).catch(showError);
if (!localStorage.getItem(TOUR_KEY)) startTour();
