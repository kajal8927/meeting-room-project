const express = require("express");
const mysql = require("mysql2");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const path = require("path");
require("dotenv").config();

const app = express();

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "change-this-secret";
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "admin@meetsync.local")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);

app.use(cors());
app.use(express.json());
app.use(express.static("public", { index: false }));

const db = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "kajal#123",
    database: process.env.DB_NAME || "meeting_room",
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

db.getConnection((err, connection) => {
    if (err) {
        console.log("MySQL connection failed:", err.message);
        return;
    }

    console.log("MySQL Connected");
    connection.release();
});

function query(sql, values = []) {
    return new Promise((resolve, reject) => {
        db.query(sql, values, (err, results) => {
            if (err) {
                reject(err);
                return;
            }

            resolve(results);
        });
    });
}

function sanitizeUser(user) {
    const email = user.email || "";
    const isAdmin = ADMIN_EMAILS.includes(email.toLowerCase());

    return {
        id: user.id,
        name: user.name,
        email,
        isAdmin
    };
}

function createToken(user) {
    return jwt.sign(sanitizeUser(user), JWT_SECRET, { expiresIn: "12h" });
}

function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;

    if (!token) {
        return res.status(401).json({ message: "Authentication required" });
    }

    try {
        req.user = jwt.verify(token, JWT_SECRET);
        next();
    } catch (error) {
        res.status(401).json({ message: "Invalid or expired token" });
    }
}

function requireAdmin(req, res, next) {
    if (!req.user?.isAdmin) {
        return res.status(403).json({ message: "Admin access required" });
    }

    next();
}

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/admin", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "admin.html"));
});

app.get("/rooms", async (req, res) => {
    try {
        const rooms = await query("SELECT * FROM rooms ORDER BY room_name ASC");
        res.json(rooms);
    } catch (error) {
        res.status(500).json({ message: "Failed to load rooms" });
    }
});

app.post("/signup", async (req, res) => {
    try {
        const { name, email, password } = req.body;

        if (!name || !email || !password) {
            return res.status(400).json({ message: "All fields required" });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        const sql = "INSERT INTO users (name, email, password) VALUES (?, ?, ?)";

        const result = await query(sql, [name, email, hashedPassword]);
        const newUser = { id: result.insertId, name, email };
        const user = sanitizeUser(newUser);

        res.status(201).json({
            message: "User created successfully",
            user,
            token: createToken(newUser)
        });
    } catch (error) {
        const isDuplicate = error.code === "ER_DUP_ENTRY";
        res.status(isDuplicate ? 400 : 500).json({
            message: isDuplicate ? "Email already exists" : "Signup failed"
        });
    }
});

app.post("/login", async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({ message: "Email and password are required" });
        }

        const results = await query("SELECT * FROM users WHERE email = ?", [email]);

        if (results.length === 0) {
            return res.status(404).json({ message: "User not found" });
        }

        const user = results[0];
        const match = await bcrypt.compare(password, user.password);

        if (!match) {
            return res.status(401).json({ message: "Wrong password" });
        }

        res.json({
            message: "Login successful",
            user: sanitizeUser(user),
            token: createToken(user)
        });
    } catch (error) {
        res.status(500).json({ message: "Login failed" });
    }
});

app.get("/me", requireAuth, async (req, res) => {
    try {
        const results = await query("SELECT id, name, email FROM users WHERE id = ?", [req.user.id]);

        if (results.length === 0) {
            return res.status(404).json({ message: "User not found" });
        }

        res.json({ user: sanitizeUser(results[0]) });
    } catch (error) {
        res.status(500).json({ message: "Failed to load profile" });
    }
});

app.post("/book", requireAuth, async (req, res) => {
    try {
        const { room_id, start_time, end_time } = req.body;

        if (!room_id || !start_time || !end_time) {
            return res.status(400).json({ message: "Room and time range are required" });
        }

        if (req.body.user_id && Number(req.body.user_id) !== Number(req.user.id)) {
            return res.status(403).json({ message: "You can only book as the signed-in user" });
        }

        const start = new Date(start_time);
        const end = new Date(end_time);

        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            return res.status(400).json({ message: "Invalid date or time" });
        }

        if (start >= end) {
            return res.status(400).json({ message: "End time must be later than start time" });
        }

        const conflicts = await query(
            `SELECT id
             FROM bookings
             WHERE room_id = ?
               AND start_time < ?
               AND end_time > ?
             LIMIT 1`,
            [room_id, end_time, start_time]
        );

        if (conflicts.length > 0) {
            return res.status(409).json({
                message: "That room is already booked for the selected time"
            });
        }

        await query(
            "INSERT INTO bookings (room_id, start_time, end_time, user_id) VALUES (?, ?, ?, ?)",
            [room_id, start_time, end_time, req.user.id]
        );

        res.status(201).json({ message: "Booked successfully" });
    } catch (error) {
        res.status(500).json({ message: "Booking failed" });
    }
});

app.get("/my-bookings", requireAuth, async (req, res) => {
    try {
        const sql = `
            SELECT bookings.*, rooms.room_name
            FROM bookings
            JOIN rooms ON bookings.room_id = rooms.id
            WHERE bookings.user_id = ?
            ORDER BY bookings.start_time DESC
        `;

        const bookings = await query(sql, [req.user.id]);
        res.json(bookings);
    } catch (error) {
        res.status(500).json({ message: "Failed to load bookings" });
    }
});

app.get("/admin/overview", requireAuth, requireAdmin, async (req, res) => {
    try {
        const [usersResult, roomsResult, bookingsResult, recentBookings] = await Promise.all([
            query("SELECT COUNT(*) AS count FROM users"),
            query("SELECT COUNT(*) AS count FROM rooms"),
            query("SELECT COUNT(*) AS count FROM bookings"),
            query(
                `SELECT bookings.id, bookings.start_time, bookings.end_time, rooms.room_name, users.name AS user_name, users.email
                 FROM bookings
                 JOIN rooms ON bookings.room_id = rooms.id
                 JOIN users ON bookings.user_id = users.id
                 ORDER BY bookings.start_time DESC
                 LIMIT 8`
            )
        ]);

        res.json({
            metrics: {
                users: usersResult[0]?.count || 0,
                rooms: roomsResult[0]?.count || 0,
                bookings: bookingsResult[0]?.count || 0
            },
            recentBookings
        });
    } catch (error) {
        res.status(500).json({ message: "Failed to load admin overview" });
    }
});

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);

});
