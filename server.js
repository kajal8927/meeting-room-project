const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');

const app = express();

app.use(cors());
app.use(express.json());

// ✅ DB CONNECTION
const db = mysql.createPool({
    host: 'mysql.railway.internal',
    user: 'root',
    password: 'djwbmcgGinQsfNgzcjnXgzliSMWeWypS',   
    database: 'railway'
});

// ✅ BOOK API (WITH CONFLICT + TRANSACTION)
app.post('/book', async (req, res) => {
    console.log("API HIT");
    console.log(req.body);

    const { room_id, user_id, start_time, end_time } = req.body;

    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        // 🔍 Check if already booked
        const [existing] = await connection.query(
            `SELECT * FROM bookings 
             WHERE room_id = ? 
             AND (start_time < ? AND end_time > ?)`,
            [room_id, end_time, start_time]
        );

        if (existing.length > 0) {
            await connection.rollback();
            return res.status(409).json({ error: "Room already booked!" });
        }

        // ✅ Insert booking
        const [result] = await connection.query(
            `INSERT INTO bookings (room_id, user_id, start_time, end_time)
             VALUES (?, ?, ?, ?)`,
            [room_id, user_id, start_time, end_time]
        );

        console.log("Inserted:", result);

        await connection.commit();

        res.json({ message: "Booking successful!" });

    } catch (err) {
        await connection.rollback();
        console.log("ERROR:", err);
        res.status(500).json({ error: err.message });
    } finally {
        connection.release();
    }
});

// ✅ SHOW BOOKINGS
app.get('/bookings', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT b.id, r.room_name, u.name, b.start_time, b.end_time
            FROM bookings b
            LEFT JOIN rooms r ON b.room_id = r.id
            LEFT JOIN users u ON b.user_id = u.id
        `);

        console.log("Bookings:", rows);

        res.json(rows);

    } catch (err) {
        console.log("ERROR:", err);
        res.status(500).json({ error: err.message });
    }
});

// ✅ TEST ROUTE
app.get('/', (req, res) => {
    res.send("Server working");
});

// ✅ START SERVER
app.listen(3000, () => {
    console.log("Server running on port 3000");
});
