const express = require("express");
const db = require("./db");
const logic = require("./attendanceLogic");

const router = express.Router();

const ACTION_LABEL = {
  check_in: "check in",
  break_start: "start a break",
  break_end: "end your break",
  check_out: "check out",
};

async function requireAdminForHoliday(req, res) {
  const employee = await db.findEmployeeById(req.session.employeeId || req.session.userId);
  if (!employee || employee.role !== "admin") {
    res.status(403).json({ error: "Admin access required for holidays." });
    return false;
  }
  return true;
}

function recordAction(type) {
  return async (req, res) => {
    try {
      const employeeId = req.session.employeeId || req.session.userId;
      const employee = await db.findEmployeeById(employeeId);
      if (!employee) return res.status(401).json({ error: "Employee session is invalid." });

      const employeeTimeZone = employee.timezone || null;
      const events = await db.getEventsForEmployee(employeeId);
      const suppliedTime = req.body?.timestampUtc;
      let actionTime = new Date();
      if (suppliedTime) {
        actionTime = new Date(suppliedTime);
        if (Number.isNaN(actionTime.getTime())) {
          return res.status(400).json({ error: "Please enter a valid check-in or check-out time." });
        }
      }
      if (actionTime.getTime() > Date.now() + 30000) {
        return res.status(400).json({ error: "Attendance time cannot be in the future." });
      }

      const actionDateKey = logic.userDateKey(actionTime.toISOString(), employeeTimeZone);
      const todayKey = logic.userDateKey(new Date().toISOString(), employeeTimeZone);
      const targetStatus = actionDateKey === todayKey
        ? logic.getStatus(events, employeeTimeZone)
        : logic.getStatusForDate(events, actionDateKey, employeeTimeZone);
      const status = targetStatus.status;
      const dayEvents = targetStatus.todayEvents || targetStatus.dayEvents || [];
      if (!logic.canPerform(status, type, dayEvents)) {
        return res.status(409).json({
          error: `That action is not available while your attendance status is ${status.replaceAll("_", " ")}.`,
        });
      }
      const lastEvent = dayEvents[dayEvents.length - 1];
      if (lastEvent && actionTime.getTime() < new Date(lastEvent.timestampUtc).getTime()) {
        return res.status(400).json({ error: "Attendance time must be after the previous event for that day." });
      }

      const { latitude, longitude, address, reason } = req.body || {};

      const event = await db.addEvent({
        employeeId,
        type,
        timestampUtc: actionTime.toISOString(),
        latitude: typeof latitude === "number" ? latitude : null,
        longitude: typeof longitude === "number" ? longitude : null,
        address: typeof address === "string" ? address.slice(0, 300) : null,
        reason: typeof reason === "string" ? reason.trim().slice(0, 200) : null,
      });
      if (!event) return res.status(500).json({ error: "Unable to save the attendance action." });

      const updated = await db.getEventsForEmployee(employeeId);
      const { status: newStatus, todayEvents: updatedToday } = logic.getStatus(updated, employeeTimeZone);
      const durations = logic.computeDurations(updatedToday);

      return res.json({ event, status: newStatus, today: updatedToday, durations });
    } catch (error) {
      console.error("Attendance action failed:", error);
      return res.status(500).json({ error: "Unable to complete the attendance action." });
    }
  };
}

router.post("/check-in", recordAction("check_in"));
router.post("/break-start", recordAction("break_start"));
router.post("/break-end", recordAction("break_end"));
router.post("/check-out", recordAction("check_out"));

router.put("/events/:id", async (req, res) => {
  const employeeId = req.session.employeeId || req.session.userId;
  const { timestampUtc, reason } = req.body || {};
  const eventTime = new Date(timestampUtc);
  if (!timestampUtc || Number.isNaN(eventTime.getTime())) {
    return res.status(400).json({ error: "Please enter a valid time for this event." });
  }

  const event = await db.updateAttendanceEvent(employeeId, req.params.id, {
    timestampUtc: eventTime.toISOString(),
    reason,
  });
  if (!event) return res.status(404).json({ error: "Attendance event not found." });
  res.json({ event });
});

router.delete("/events/:id", async (req, res) => {
  const employeeId = req.session.employeeId || req.session.userId;
  const deleted = await db.deleteAttendanceEvent(employeeId, req.params.id);
  if (!deleted) return res.status(404).json({ error: "Attendance event not found." });
  res.json({ success: true });
});

router.get("/today", async (req, res) => {
  const employeeId = req.session.employeeId || req.session.userId;
  const employee = await db.findEmployeeById(employeeId);
  const employeeTimeZone = employee && (employee.timezone || null);
  const events = await db.getEventsForEmployee(employeeId);
  const { status, todayEvents } = logic.getStatus(events, employeeTimeZone);
  const durations = logic.computeDurations(todayEvents);
  res.json({ status, today: todayEvents, durations });
});

router.get("/history", async (req, res) => {
  const employeeId = req.session.employeeId || req.session.userId;
  const employee = await db.findEmployeeById(employeeId);
  const employeeTimeZone = employee && (employee.timezone || null);
  const period = `${req.query.period || "day"}`.trim().toLowerCase();
  const events = await db.getEventsForEmployee(employeeId);

  const [startKey, endKey] = logic.getPeriodDateRange(period, employeeTimeZone);
  let summaries = logic.buildDailySummariesBetween(events, startKey, endKey, employeeTimeZone);
  if (period === "day") {
    const [todayKey] = logic.getPeriodDateRange("day", employeeTimeZone);
    summaries = summaries.filter((day) => day.date === todayKey);
  }
  res.json({ days: summaries, period });
});

router.get("/history/employee/:employeeId", async (req, res) => {
  const admin = await db.findEmployeeById(req.session.employeeId || req.session.userId);
  if (!admin || admin.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }

  const employee = await db.findEmployeeById(req.params.employeeId);
  if (!employee) return res.status(404).json({ error: "Employee not found." });

  const employeeTimeZone = employee.timezone || null;
  const period = `${req.query.period || "day"}`.trim().toLowerCase();
  const events = await db.getEventsForEmployee(employee.id);
  const [startKey, endKey] = logic.getPeriodDateRange(period, employeeTimeZone);
  const days = logic.buildDailySummariesBetween(events, startKey, endKey, employeeTimeZone);

  return res.json({
    employee: {
      id: employee.id,
      fullName: employee.fullName,
      username: employee.username,
      role: employee.role,
      location: employee.location || null,
      timezone: employee.timezone || null,
    },
    days,
    period,
  });
});

router.get("/leaves", async (req, res) => {
  try {
    const employeeId = req.session.employeeId || req.session.userId;
    const employee = await db.findEmployeeById(employeeId);
    const leaves = await db.getLeaves(employeeId, employee?.role === "admin");
    res.json({ leaves });
  } catch (error) {
    console.error("Error fetching leaves:", error);
    res.status(500).json({ error: "Failed to fetch leaves" });
  }
});

router.post("/leaves", async (req, res) => {
  try {
    const employee = await db.findEmployeeById(req.session.employeeId || req.session.userId);
    const { name, type, location, startDate, endDate, reason, status } = req.body;
    const leaveType = type || "Annual Leave";
    if (!name || !startDate || !endDate || !reason) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    if (String(endDate) < String(startDate)) {
      return res.status(400).json({ error: "End date cannot be before start date." });
    }
    if (String(leaveType).toLowerCase() === "holiday" && !(await requireAdminForHoliday(req, res))) return;
    const leave = await db.createLeave({
      employeeId: employee.id,
      employeeName: employee.fullName || employee.username || "Employee",
      name: `${name}`.trim(),
      type: leaveType,
      location: location || employee.location || "India",
      startDate,
      endDate,
      reason: `${reason}`.trim(),
      status: employee.role === "admin" ? (status || "Pending") : "Requested",
    });
    res.json({ leave });
  } catch (error) {
    console.error("Error creating leave:", error);
    res.status(500).json({ error: "Failed to create leave" });
  }
});

router.put("/leaves/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const employeeId = req.session.employeeId || req.session.userId;
    const employee = await db.findEmployeeById(employeeId);
    const { name, type, location, startDate, endDate, reason, status } = req.body;
    const existingLeave = await db.getLeaveById(id);
    if (!existingLeave) {
      return res.status(404).json({ error: "Leave not found" });
    }
    if (startDate && endDate && String(endDate) < String(startDate)) {
      return res.status(400).json({ error: "End date cannot be before start date." });
    }
    const ownerId = existingLeave.employeeId || existingLeave.employee_id;
    if (employee?.role !== "admin" && String(ownerId) !== String(employeeId)) {
      return res.status(403).json({ error: "You can only update your own leave requests." });
    }
    const isHoliday = String(existingLeave.type || "").toLowerCase() === "holiday" || String(type || "").toLowerCase() === "holiday";
    if (isHoliday && !(await requireAdminForHoliday(req, res))) return;
    const leave = await db.updateLeave(id, {
      employeeId: existingLeave.employeeId || existingLeave.employee_id || req.session.employeeId || req.session.userId,
      employeeName: existingLeave.employeeName || existingLeave.employee_name || (employee && employee.fullName) || "Employee",
      name: name || existingLeave.name || existingLeave.employeeName || "Leave request",
      type,
      location: location || existingLeave.location || (employee && employee.location) || "India",
      startDate,
      endDate,
      reason,
      status: employee?.role === "admin" ? (status || existingLeave.status || "Pending") : (existingLeave.status || "Requested"),
    });
    res.json({ leave });
  } catch (error) {
    console.error("Error updating leave:", error);
    res.status(500).json({ error: "Failed to update leave" });
  }
});

router.delete("/leaves/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const employeeId = req.session.employeeId || req.session.userId;
    const employee = await db.findEmployeeById(employeeId);
    const existingLeave = await db.getLeaveById(id);
    if (!existingLeave) {
      return res.status(404).json({ error: "Leave not found" });
    }
    const ownerId = existingLeave.employeeId || existingLeave.employee_id;
    if (employee?.role !== "admin" && String(ownerId) !== String(employeeId)) {
      return res.status(403).json({ error: "You can only delete your own leave requests." });
    }
    if (String(existingLeave.type || "").toLowerCase() === "holiday" && !(await requireAdminForHoliday(req, res))) return;
    const success = await db.deleteLeave(id);
    res.json({ success: true });
  } catch (error) {
    console.error("Error deleting leave:", error);
    res.status(500).json({ error: "Failed to delete leave" });
  }
});

module.exports = router;
