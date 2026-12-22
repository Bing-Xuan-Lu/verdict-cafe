const statusTimer = setInterval(() => { renderMeetingStatus(); tickSeats(); }, 1000);
restoreControls();
connect();
loadMembers().catch(showError);
loadRoster().catch(showError);
Promise.all([loadEngines(), loadProjects()]).then(() => { renderProjects(); refreshJoin(); return loadMcp(); }).catch(showError);
if (!localStorage.getItem(TOUR_KEY)) startTour();
