const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const db = require("./db");
const { requireAuth } = require("./middleware");
const { supabase } = require("./supabase");

const router = express.Router();

const USERNAME_RE = /^[a-zA-Z0-9_.]{3,32}$/;

function getConfiguredAppUrl(req) {
  const configured = process.env.APP_URL || process.env.PUBLIC_APP_URL || process.env.FRONTEND_URL;
  if (configured) {
    return configured.replace(/\/+$/, "");
  }

  const host = req && req.get ? req.get("host") : "localhost:3333";
  const protocol = req && req.protocol ? req.protocol : "http";
  return `${protocol}://${host}`;
}

function getMicrosoftOAuthRedirectUrl(req) {
  const appUrl = getConfiguredAppUrl(req);
  return new URL("/", appUrl).toString();
}

function getMicrosoftLoginErrorUrl(req) {
  const url = new URL("/", getConfiguredAppUrl(req));
  url.searchParams.set("microsoft_error", "Microsoft sign-in could not be started. Check the Azure provider settings in Supabase.");
  return url.toString();
}

async function canManageEmployees(req, res, next) {
  try {
    const employees = await db.getEmployees();
    if (employees.length === 0) {
      // Allow the first account to be created without an admin so the app can bootstrap.
      return next();
    }

    if (!req.session || !(req.session.employeeId || req.session.userId)) {
      return res.status(401).json({ error: "Admin authentication required." });
    }

    const employee = await db.findEmployeeById(req.session.employeeId || req.session.userId);
    if (!employee || employee.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

const createEmployeeHandler = async (req, res) => {
  try {
    const { username, password, fullName, role = "employee", location, timezone, dailyBreakAllowanceMinutes } = req.body || {};

    if (!username || !password || !fullName) {
      return res.status(400).json({ error: "Full name, username and password are all required." });
    }
    if (!USERNAME_RE.test(username.trim())) {
      return res.status(400).json({
        error: "Username must be 3-32 characters: letters, numbers, underscore or dot only.",
      });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters." });
    }
    const existing = await db.findEmployeeByUsername(username);
    if (existing) {
      return res.status(409).json({ error: "That username is already taken." });
    }

    const employees = await db.getEmployees();
    const requestedRole = role === "user" ? "employee" : role;
    const selectedRole = employees.length === 0 ? "admin" : requestedRole;
    if (!["employee", "admin"].includes(selectedRole)) {
      return res.status(400).json({ error: "Role must be employee or admin." });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const employee = await db.createEmployee({
      username,
      passwordHash,
      fullName,
      role: selectedRole,
      location: location || null,
      timezone: timezone || null,
      dailyBreakAllowanceMinutes: dailyBreakAllowanceMinutes || 60,
    });
    res.json({
      id: employee.id,
      username: employee.username,
      fullName: employee.fullName,
      role: employee.role,
      location: employee.location || null,
      timezone: employee.timezone || null,
      dailyBreakAllowanceMinutes: employee.dailyBreakAllowanceMinutes || 60,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Internal error' });
  }
};

router.post("/create-employee", canManageEmployees, createEmployeeHandler);

router.post("/create-user", canManageEmployees, async (req, res) => {
  return createEmployeeHandler(req, res);
});

router.put("/employees/:id", canManageEmployees, async (req, res) => {
  try {
    const { username, password, fullName, role, location, timezone } = req.body || {};
    if (!username || !fullName) {
      return res.status(400).json({ error: "Full name and username are required." });
    }
    if (!USERNAME_RE.test(username.trim())) {
      return res.status(400).json({ error: "Username must be 3-32 characters: letters, numbers, underscore or dot only." });
    }
    if (!['employee', 'admin'].includes(role)) {
      return res.status(400).json({ error: "Role must be employee or admin." });
    }
    const existingUsername = await db.findEmployeeByUsername(username);
    const target = await db.findEmployeeById(req.params.id);
    if (!target) return res.status(404).json({ error: "Employee not found." });
    if (existingUsername && existingUsername.id !== target.id) {
      return res.status(409).json({ error: "That username is already taken." });
    }
    if (password && password.length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters." });
    }
    const passwordHash = password ? await bcrypt.hash(password, 10) : undefined;
    const employee = await db.updateEmployee(req.params.id, { username, passwordHash, fullName, role, location, timezone });
    if (!employee) return res.status(404).json({ error: "Employee not found." });
    res.json({ employee });
  } catch (err) {
    res.status(500).json({ error: err.message || "Internal error" });
  }
});

router.delete("/employees/:id", canManageEmployees, async (req, res) => {
  try {
    if (String(req.params.id) === String(req.session.employeeId || req.session.userId)) {
      return res.status(400).json({ error: "You cannot delete your own account." });
    }
    const target = await db.findEmployeeById(req.params.id);
    if (!target) return res.status(404).json({ error: "Employee not found." });
    if (target.role === "admin") {
      const admins = (await db.getEmployees()).filter((employee) => employee.role === "admin");
      if (admins.length <= 1) return res.status(400).json({ error: "The last admin account cannot be deleted." });
    }
    const success = await db.deleteEmployee(req.params.id);
    if (!success) return res.status(404).json({ error: "Employee not found." });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message || "Internal error" });
  }
});

router.post("/login", async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }
  const employee = await db.findEmployeeByUsername(username);
  if (!employee) {
    return res.status(401).json({ error: "Incorrect username or password." });
  }

  const ok = await bcrypt.compare(password, employee.passwordHash);
  if (!ok) {
    return res.status(401).json({ error: "Incorrect username or password." });
  }

  req.session.employeeId = employee.id;
  req.session.userId = employee.id;
  req.session.loginAt = new Date().toISOString();
  res.json({
    id: employee.id,
    username: employee.username,
    fullName: employee.fullName,
    role: employee.role,
    location: employee.location || null,
    timezone: employee.timezone || null,
    dailyBreakAllowanceMinutes: employee.dailyBreakAllowanceMinutes || 60,
    loggedInAt: req.session.loginAt,
  });
});

router.post("/logout", (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error("Session destroy error:", err);
      return res.status(500).json({ error: "Logout failed" });
    }
    res.clearCookie("crm_session");
    res.clearCookie("connect.sid");
    res.json({ ok: true });
  });
});

router.get("/me", async (req, res) => {
  const employeeId = req.session?.employeeId || req.session?.userId;
  if (!employeeId) return res.json({ employee: null });
  const employee = await db.findEmployeeById(employeeId);
  if (!employee) return res.json({ employee: null });
  res.json({
    employee: {
      id: employee.id,
      username: employee.username,
      fullName: employee.fullName,
      role: employee.role,
      location: employee.location || null,
      timezone: employee.timezone || null,
      dailyBreakAllowanceMinutes: employee.dailyBreakAllowanceMinutes || 60,
      loggedInAt: req.session.loginAt || null,
    },
  });
});

// Microsoft OAuth Login
router.get("/microsoft/login", async (req, res) => {
  try {
    const redirectTo = getMicrosoftOAuthRedirectUrl(req);

    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: "azure",
      options: {
        redirectTo,
        scopes: "openid profile email",
      }
    });

    if (error) throw error;
    if (!data.url) throw new Error("Supabase did not return an OAuth URL.");
    return res.redirect(302, data.url);
  } catch (err) {
    console.error("Microsoft OAuth initiation failed:", err.message || err);
    return res.redirect(302, getMicrosoftLoginErrorUrl(req));
  }
});

router.post("/microsoft/sync", async (req, res) => {
  try {
    const { accessToken } = req.body || {};
    if (!accessToken) {
      return res.status(400).json({ error: "Microsoft sign-in did not return an access token." });
    }

    const { data, error } = await supabase.auth.getUser(accessToken);
    if (error || !data.user) {
      return res.status(401).json({ error: "Microsoft sign-in could not be verified. Please try again." });
    }

    const microsoftUser = data.user;
    const azureIdentity = microsoftUser.identities?.find((item) => item.provider === "azure");
    if (microsoftUser.app_metadata?.provider !== "azure" && !azureIdentity) {
      return res.status(403).json({ error: "This account did not sign in through Microsoft." });
    }
    const identity = azureIdentity?.identity_data || {};
    const email = microsoftUser.email
      || identity.email
      || identity.preferred_username
      || microsoftUser.user_metadata?.email
      || microsoftUser.user_metadata?.preferred_username;
    if (!email) {
      return res.status(400).json({
        error: "Microsoft did not provide an email address. Enable the email claim for the Azure app and try again.",
      });
    }

    const fullName = microsoftUser.user_metadata?.full_name
      || microsoftUser.user_metadata?.name
      || identity.name
      || [identity.given_name, identity.family_name].filter(Boolean).join(" ")
      || email.split("@")[0];
    const microsoftUserId = microsoftUser.id;

    // Try to find existing employee by email
    let employee = await db.findEmployeeByMicrosoftUserId(microsoftUserId);
    if (!employee) employee = await db.findEmployeeByEmail(email);

    if (employee) {
      // Link Microsoft account to existing employee while preserving the backend-managed username.
      await db.updateEmployee(employee.id, {
        username: employee.username,
        fullName: employee.fullName,
        role: employee.role,
        microsoftUserId: microsoftUserId,
        microsoftEmail: email.toLowerCase(),
      });

      req.session.employeeId = employee.id;
      req.session.userId = employee.id;
      req.session.loginAt = new Date().toISOString();
      req.session.microsoftUserId = microsoftUserId;
      
      return res.json({
        id: employee.id,
        username: employee.username,
        fullName: employee.fullName,
        role: employee.role,
        location: employee.location || null,
        timezone: employee.timezone || null,
        dailyBreakAllowanceMinutes: employee.dailyBreakAllowanceMinutes || 60,
        loggedInAt: req.session.loginAt,
      });
    } else {
      // Create new employee account
      const employees = await db.getEmployees();
      const role = employees.length === 0 ? "admin" : "employee";
      
      const username = email.split("@")[0].replace(/[^a-zA-Z0-9_.]/g, "").slice(0, 24)
        || `microsoft_${microsoftUserId.slice(0, 8)}`;
      
      // Check if username exists, append number if needed
      let finalUsername = username;
      let counter = 1;
      while (await db.findEmployeeByUsername(finalUsername)) {
        finalUsername = `${username}${counter}`;
        counter++;
      }

      const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      
      employee = await db.createEmployee({
        username: finalUsername,
        passwordHash,
        fullName,
        role,
        microsoftUserId: microsoftUserId,
        microsoftEmail: email.toLowerCase(),
        location: null,
        timezone: null,
        dailyBreakAllowanceMinutes: 60,
      });
      if (!employee) {
        return res.status(500).json({ error: "Unable to create your employee account. Please contact an administrator." });
      }

      req.session.employeeId = employee.id;
      req.session.userId = employee.id;
      req.session.loginAt = new Date().toISOString();
      req.session.microsoftUserId = microsoftUserId;
      
      return res.json({
        id: employee.id,
        username: employee.username,
        fullName: employee.fullName,
        role: employee.role,
        location: employee.location || null,
        timezone: employee.timezone || null,
        dailyBreakAllowanceMinutes: employee.dailyBreakAllowanceMinutes || 60,
        loggedInAt: req.session.loginAt,
      });
    }
  } catch (err) {
    console.error("Microsoft sync error:", err.message || err);
    res.status(500).json({ error: "Failed to complete Microsoft sign-in. Please try again." });
  }
});

module.exports = router;
