const express = require("express");
const cors = require("cors");
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const path = require("path");
require("dotenv").config();

const app = express();

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "change-this-secret";

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "admin@meetsync.local")
  .split(",")
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

app.use(cors());
app.use(express.json());
app.use(express.static("public", { index: false }));

// ---------------- DB POOL ----------------
const db = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "meeting_room",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

// ---------------- HELPERS ----------------
function sanitizeUser(user) {
  const email = user.email || "";
  return {
    id: user.id,
    name: user.name,
    email,
    isAdmin: ADMIN_EMAILS.includes(email.toLowerCase())
  };
}

function createToken(user) {
  return jwt.sign(sanitizeUser(user), JWT_SECRET, { expiresIn: "12h" });
}

function parseBookingWindow(startTime, endTime) {
  const start = new Date(startTime);
  const end = new Date(endTime);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return { error: "Invalid booking time" };
  }

  if (start >= end) {
    return { error: "End time must be later than start time" };
  }

  return { start, end };
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ message: "Authentication required" });
  }

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ message: "Invalid or expired token" });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user?.isAdmin) {
    return res.status(403).json({ message: "Admin access required" });
  }
  next();
}

// ---------------- ROUTES ----------------

// Home
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Admin page
app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

// Rooms
app.get("/rooms", async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM rooms ORDER BY room_name ASC");
    res.json(rows);
  } catch {
    res.status(500).json({ message: "Failed to load rooms" });
  }
});

app.get("/rooms/availability", async (req, res) => {
  const { start_time, end_time } = req.query;

  const window = parseBookingWindow(start_time, end_time);
  if (window.error) {
    return res.status(400).json({ message: window.error });
  }

  try {
    const [rows] = await db.query(
      `SELECT r.*,
              CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM bookings b
                  WHERE b.room_id = r.id
                    AND b.start_time < ?
                    AND b.end_time > ?
                ) THEN 0
                ELSE 1
              END AS is_available
       FROM rooms r
       ORDER BY r.room_name ASC`,
      [end_time, start_time]
    );

    res.json(rows);
  } catch {
    res.status(500).json({ message: "Failed to check room availability" });
  }
});

// ---------------- AUTH ----------------

// Signup
app.post("/signup", async (req, res) => {
  try {
    const name = req.body.name?.trim();
    const email = req.body.email?.trim().toLowerCase();
    const password = req.body.password;

    if (!name || !email || !password) {
      return res.status(400).json({ message: "All fields required" });
    }

    const hashed = await bcrypt.hash(password, 10);

    const [result] = await db.query(
      "INSERT INTO users (name, email, password) VALUES (?, ?, ?)",
      [name, email, hashed]
    );

    const user = { id: result.insertId, name, email };

    res.status(201).json({
      message: "User created",
      user: sanitizeUser(user),
      token: createToken(user)
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ message: "Email already exists" });
    }
    res.status(500).json({ message: "Signup failed" });
  }
});

// Login
app.post("/login", async (req, res) => {
  try {
    const email = req.body.email?.trim().toLowerCase();
    const password = req.body.password;

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const [rows] = await db.query(
      "SELECT * FROM users WHERE email = ?",
      [email]
    );

    if (rows.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const user = rows[0];
    const match = await bcrypt.compare(password, user.password);

    if (!match) {
      return res.status(401).json({ message: "Wrong password" });
    }

    res.json({
      message: "Login successful",
      user: sanitizeUser(user),
      token: createToken(user)
    });
  } catch {
    res.status(500).json({ message: "Login failed" });
  }
});

// Current user
app.get("/me", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT id, name, email FROM users WHERE id = ?",
      [req.user.id]
    );

    if (!rows.length) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({ user: sanitizeUser(rows[0]) });
  } catch {
    res.status(500).json({ message: "Failed to load profile" });
  }
});

// ---------------- BOOKING ----------------

app.post("/book", requireAuth, async (req, res) => {
  const { room_id, start_time, end_time } = req.body;

  if (!room_id || !start_time || !end_time) {
    return res.status(400).json({ message: "Missing fields" });
  }

  const window = parseBookingWindow(start_time, end_time);
  if (window.error) {
    return res.status(400).json({ message: window.error });
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const [conflict] = await connection.query(
      `SELECT id FROM bookings
       WHERE room_id = ?
       AND start_time < ?
       AND end_time > ?`,
      [room_id, end_time, start_time]
    );

    if (conflict.length > 0) {
      await connection.rollback();
      return res.status(409).json({ message: "Room already booked" });
    }

    await connection.query(
      `INSERT INTO bookings (room_id, user_id, start_time, end_time)
       VALUES (?, ?, ?, ?)`,
      [room_id, req.user.id, start_time, end_time]
    );

    await connection.commit();

    res.status(201).json({ message: "Booking successful" });
  } catch (err) {
    await connection.rollback();
    res.status(500).json({ message: "Booking failed" });
  } finally {
    connection.release();
  }
});

// My bookings
app.get("/my-bookings", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT b.*, r.room_name
       FROM bookings b
       JOIN rooms r ON b.room_id = r.id
       WHERE b.user_id = ?
       ORDER BY b.start_time DESC`,
      [req.user.id]
    );

    res.json(rows);
  } catch {
    res.status(500).json({ message: "Failed to load bookings" });
  }
});

app.delete("/bookings/:id", requireAuth, async (req, res) => {
  try {
    const bookingId = Number(req.params.id);

    if (!bookingId) {
      return res.status(400).json({ message: "Invalid booking id" });
    }

    const [rows] = await db.query(
      `SELECT id, user_id
       FROM bookings
       WHERE id = ?`,
      [bookingId]
    );

    if (!rows.length) {
      return res.status(404).json({ message: "Booking not found" });
    }

    const booking = rows[0];
    if (booking.user_id !== req.user.id && !req.user.isAdmin) {
      return res.status(403).json({ message: "You can only cancel your own bookings" });
    }

    await db.query("DELETE FROM bookings WHERE id = ?", [bookingId]);
    res.json({ message: "Booking cancelled" });
  } catch {
    res.status(500).json({ message: "Failed to cancel booking" });
  }
});

// ---------------- ADMIN ----------------

app.get("/admin/overview", requireAuth, requireAdmin, async (req, res) => {
  try {
    const [[userRows], [roomRows], [bookingRows], [recentRows]] = await Promise.all([
      db.query("SELECT COUNT(*) AS count FROM users"),
      db.query("SELECT COUNT(*) AS count FROM rooms"),
      db.query("SELECT COUNT(*) AS count FROM bookings"),
      db.query(
        `SELECT b.id, b.start_time, b.end_time,
                r.room_name, u.name AS user_name, u.email
         FROM bookings b
         JOIN rooms r ON b.room_id = r.id
         JOIN users u ON b.user_id = u.id
         ORDER BY b.start_time DESC
         LIMIT 8`
      )
    ]);

    res.json({
      metrics: {
        users: userRows[0].count,
        rooms: roomRows[0].count,
        bookings: bookingRows[0].count
      },
      recentBookings: recentRows
    });
  } catch {
    res.status(500).json({ message: "Admin overview failed" });
  }
});

// ---------------- START SERVER ----------------
function startServer(port) {
  const server = app.listen(port, () => {
    console.log(`Server running on port ${port}`);
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      const nextPort = Number(port) + 1;
      console.warn(`Port ${port} is already in use. Trying port ${nextPort}...`);
      startServer(nextPort);
      return;
    }

    console.error("Failed to start server:", err.message);
    process.exit(1);
  });
}

startServer(Number(PORT));
