const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'corc-super-secret-key-2026-provision';

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
    }
}));

// Database Setup
let DB_URL = process.env.DATABASE_URL;

if (!DB_URL) {
    console.error('DATABASE_URL environment variable is not set.');
    process.exit(1);
}

// Automatically switch to Supabase transaction pooler port (6543) if port 5432 is configured
if (DB_URL.includes('pooler.supabase.com:5432')) {
    DB_URL = DB_URL.replace('pooler.supabase.com:5432', 'pooler.supabase.com:6543');
}

const pool = new Pool({
    connectionString: DB_URL,
    ssl: (DB_URL.includes('localhost') || DB_URL.includes('127.0.0.1')) ? false : { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
});

const INIT_SQL = `
    CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        full_name TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS children (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        admission_no TEXT,
        dob TEXT,
        sex TEXT,
        mobile TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE children ADD COLUMN IF NOT EXISTS admission_no TEXT;
    ALTER TABLE children ADD COLUMN IF NOT EXISTS is_autism BOOLEAN DEFAULT FALSE;
    ALTER TABLE children ADD COLUMN IF NOT EXISTS age TEXT;
    ALTER TABLE children ADD COLUMN IF NOT EXISTS age_at_creation TEXT;

    CREATE TABLE IF NOT EXISTS assessments (
        id SERIAL PRIMARY KEY,
        child_id INTEGER REFERENCES children(id) ON DELETE CASCADE,
        child_name TEXT NOT NULL,
        form_type TEXT NOT NULL,
        data JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE assessments ADD COLUMN IF NOT EXISTS age_at_creation TEXT;

    DO $$
    BEGIN
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name='assessments' AND column_name='data' AND data_type='text'
        ) THEN
            BEGIN
                ALTER TABLE assessments ALTER COLUMN data TYPE JSONB USING data::jsonb;
            EXCEPTION WHEN OTHERS THEN
                NULL;
            END;
        END IF;
    END $$;

    CREATE TABLE IF NOT EXISTS therapy_attendance (
        id SERIAL PRIMARY KEY,
        child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
        therapy_type TEXT NOT NULL,
        date TEXT NOT NULL,
        time_slot TEXT,
        therapist_name TEXT,
        sub_therapy TEXT,
        fee REAL,
        concession REAL,
        to_be_paid REAL,
        paid REAL,
        balance REAL,
        notes TEXT,
        status TEXT DEFAULT 'Present',
        payment_mode TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE therapy_attendance ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'Present';
    ALTER TABLE therapy_attendance ADD COLUMN IF NOT EXISTS payment_mode TEXT;

    CREATE TABLE IF NOT EXISTS therapists (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        therapy_type TEXT,
        fee REAL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE therapists ALTER COLUMN therapy_type DROP NOT NULL;
    ALTER TABLE therapists ALTER COLUMN fee DROP NOT NULL;

    CREATE TABLE IF NOT EXISTS therapy_fees (
        id SERIAL PRIMARY KEY,
        therapy_type TEXT UNIQUE NOT NULL,
        fee REAL NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS schedules (
        id SERIAL PRIMARY KEY,
        date TEXT NOT NULL,
        child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
        time_slot TEXT NOT NULL,
        therapy_type TEXT NOT NULL,
        therapist_name TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_assessments_child_id ON assessments(child_id);
    CREATE INDEX IF NOT EXISTS idx_assessments_form_type ON assessments(form_type);
    CREATE INDEX IF NOT EXISTS idx_assessments_data_gin ON assessments USING gin (data);
    CREATE INDEX IF NOT EXISTS idx_therapy_attendance_child_id ON therapy_attendance(child_id);
    CREATE INDEX IF NOT EXISTS idx_therapy_attendance_date ON therapy_attendance(date);
    CREATE INDEX IF NOT EXISTS idx_children_admission_no ON children(admission_no);
    CREATE INDEX IF NOT EXISTS idx_schedules_date ON schedules(date);
    CREATE INDEX IF NOT EXISTS idx_schedules_child_id ON schedules(child_id);
    CREATE INDEX IF NOT EXISTS idx_therapy_attendance_lookup ON therapy_attendance(child_id, date, time_slot);

    UPDATE schedules SET time_slot = '4.00 - 4.30' WHERE time_slot = '4.00 - 5.00';
    UPDATE therapy_attendance SET time_slot = '4.00 - 4.30' WHERE time_slot = '4.00 - 5.00';
    UPDATE assessments SET form_type = 'Consultation Form' WHERE form_type = 'Rapid Assessment';
    UPDATE children SET admission_no = REGEXP_REPLACE(admission_no, '^ADM([-_]?)', 'EIC\\1', 'i') WHERE admission_no ILIKE 'ADM%';
    UPDATE children SET age_at_creation = age WHERE age_at_creation IS NULL AND age IS NOT NULL;
    UPDATE assessments SET age_at_creation = COALESCE(data->>'age_at_creation', data->>'age') WHERE form_type IN ('Consultation Form', 'Rapid Assessment') AND age_at_creation IS NULL;
`;

const DEFAULT_THERAPY_FEES = [
    { type: "Assessment and Goal setting", fee: 250 },
    { type: "Medical review", fee: 300 },
    { type: "Physiotherapy", fee: 250 },
    { type: "Occupational Therapy", fee: 250 },
    { type: "Sensory integration Sessions", fee: 100 },
    { type: "Speech Training Sessions", fee: 150 },
    { type: "Hydro therapy Sessions", fee: 100 },
    { type: "ADL Sessions", fee: 100 },
    { type: "Outdoor Activity Sessions", fee: 100 },
    { type: "Academic Sessions", fee: 100 },
    { type: "Music Therapy", fee: 100 },
    { type: "Reflex Therapy", fee: 250 },
    { type: "Siddha Treatment", fee: 0 },
    { type: "Home programme", fee: 0 },
    { type: "Nursing care and counselling", fee: 0 },
    { type: "Orthotic Review", fee: 0 },
    { type: "Other services", fee: 0 }
];

const DEFAULT_THERAPISTS = [
    "Dr. Alen Sam",
    "Dr. Belsi Felix",
    "Mr. Fredly",
    "Ms. Jeya Nadhini",
    "Ms. Anisha",
    "Dr. Vijayasanthi",
    "Mr. Justin Vens",
    "Mr. Natharajan",
    "Mr. Jenish",
    "Dr. Mohandoss",
    "Mr. Vimal",
    "Ms. Vidhya",
    "Ms. Lega"
];

async function seedDefaultTherapyFees() {
    try {
        for (const item of DEFAULT_THERAPY_FEES) {
            await pool.query(
                `INSERT INTO therapy_fees (therapy_type, fee)
                 VALUES ($1, $2)
                 ON CONFLICT (therapy_type) DO NOTHING`,
                [item.type, item.fee]
            );
        }
        await pool.query(`
            INSERT INTO therapy_fees (therapy_type, fee)
            SELECT DISTINCT therapy_type, fee FROM therapists 
            WHERE therapy_type IS NOT NULL AND therapy_type != ''
            ON CONFLICT (therapy_type) DO NOTHING
        `).catch(() => { });
        console.log('Default therapy fees checked/seeded successfully.');
    } catch (e) {
        console.error('Error seeding default therapy fees:', e.message);
    }
}

async function seedDefaultTherapists() {
    try {
        const existing = await pool.query(`SELECT count(*) FROM therapists`);
        if (parseInt(existing.rows[0].count, 10) === 0) {
            for (const name of DEFAULT_THERAPISTS) {
                await pool.query(
                    `INSERT INTO therapists (name, therapy_type, fee) VALUES ($1, '', 0)`,
                    [name]
                );
            }
            console.log('Default therapists seeded successfully.');
        }
    } catch (e) {
        console.error('Error seeding default therapists:', e.message);
    }
}

async function seedDefaultUsers() {
    try {
        const adminHash = await bcrypt.hash('admin', 10);
        const staffHash = await bcrypt.hash('staff', 10);
        const staff8Hash = await bcrypt.hash('staff8', 10);
        const autismHash = await bcrypt.hash('autism', 10);

        const existing = await pool.query(`SELECT count(*) FROM users`);
        if (parseInt(existing.rows[0].count, 10) === 0) {
            await pool.query(`
                INSERT INTO users (username, password_hash, role, full_name) VALUES
                ('admin', $1, 'admin', 'Administrator'),
                ('staff', $2, 'staff', 'Staff (Under 8)'),
                ('staff8', $3, 'staff8', 'Staff (8 & Above)'),
                ('autism', $4, 'autism', 'Staff (Autism / ASD)')
            `, [adminHash, staffHash, staff8Hash, autismHash]);
            console.log('Default users seeded successfully.');
        } else {
            const checkAutism = await pool.query(`SELECT 1 FROM users WHERE LOWER(username) IN ('autism', 'asd')`);
            if (checkAutism.rows.length === 0) {
                await pool.query(
                    `INSERT INTO users (username, password_hash, role, full_name) VALUES ('autism', $1, 'autism', 'Staff (Autism / ASD)')`,
                    [autismHash]
                );
                console.log('Default autism user seeded successfully.');
            }
        }
    } catch (e) {
        console.error('Error seeding default users:', e.message);
    }
}

let isDbReady = false;
async function ensureDbInit() {
    if (isDbReady) return;
    try {
        const check = await pool.query(`SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='therapy_fees' LIMIT 1`);
        if (check.rows.length === 0) {
            console.log('Initializing database tables & indexes...');
            await pool.query(INIT_SQL);
            await seedDefaultUsers();
            await seedDefaultTherapyFees();
            await seedDefaultTherapists();
        } else {
            await seedDefaultUsers();
        }
        await pool.query(`
            ALTER TABLE children ADD COLUMN IF NOT EXISTS admission_no TEXT;
            ALTER TABLE children ADD COLUMN IF NOT EXISTS is_autism BOOLEAN DEFAULT FALSE;
            ALTER TABLE children ADD COLUMN IF NOT EXISTS age TEXT;
            ALTER TABLE children ADD COLUMN IF NOT EXISTS age_at_creation TEXT;
            ALTER TABLE assessments ADD COLUMN IF NOT EXISTS age_at_creation TEXT;
            UPDATE children SET age_at_creation = age WHERE age_at_creation IS NULL AND age IS NOT NULL;
            UPDATE assessments SET age_at_creation = COALESCE(data->>'age_at_creation', data->>'age') WHERE form_type IN ('Consultation Form', 'Rapid Assessment') AND age_at_creation IS NULL;
            UPDATE children 
            SET admission_no = REGEXP_REPLACE(admission_no, '^ADM([-_]?)', 'EIC\\1', 'i')
            WHERE admission_no ILIKE 'ADM%';
        `);
        await migrateAdmissionNumbersAndAutism();
        await backfillMissingAdmissionNumbers();
        isDbReady = true;
    } catch (err) {
        console.error('Error in ensureDbInit:', err.message);
    }
}

ensureDbInit();

// ─── Authentication Middleware ──────────────────────────────────────────────
function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Authentication token required' });

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ error: 'Invalid or expired session token' });
        req.user = user;
        next();
    });
}

function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Administrator access required' });
    }
    next();
}

function getUserRoleFromReq(req) {
    let role = null;
    if (req.user && req.user.role) role = req.user.role;
    else if (req.query && req.query.role) role = req.query.role;
    else if (req.query && (req.query.autism === 'true' || req.query.autism === true || req.query.asd === 'true')) role = 'autism';
    else {
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];
        if (token) {
            try {
                const decoded = jwt.verify(token, JWT_SECRET);
                role = decoded?.role;
            } catch (e) { }
        }
    }
    if (role === 'asd') return 'autism';
    return role;
}

// ─── DB Init API ─────────────────────────────────────────────────────────────
app.get('/api/init-db', async (req, res) => {
    try {
        await pool.query(INIT_SQL);
        await seedDefaultUsers();
        await seedDefaultTherapyFees();
        await seedDefaultTherapists();
        res.json({ message: 'Database tables and indexes initialized successfully!' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Auth APIs ─────────────────────────────────────────────────────────────
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ error: 'Username and password required' });
    }

    try {
        const u = username.trim().toLowerCase();
        const userRes = await pool.query(`SELECT * FROM users WHERE LOWER(username) = $1`, [u]);

        let user = userRes.rows[0];
        let passwordMatches = false;

        if (user) {
            passwordMatches = await bcrypt.compare(password, user.password_hash);
        } else {
            // Fallback for bootstrap
            if ((u === 'admin' && password === 'admin') ||
                (u === 'staff' && password === 'staff') ||
                (u === 'staff8' && password === 'staff8') ||
                (u === 'autism' && (password === 'autism' || password === 'asd')) ||
                (u === 'asd' && (password === 'asd' || password === 'autism'))) {
                const hash = await bcrypt.hash(password, 10);
                const role = (u === 'asd' || u === 'autism') ? 'autism' : u;
                const name = u === 'admin' ? 'Administrator' :
                    (u === 'staff' ? 'Staff (Under 8)' :
                        (u === 'staff8' ? 'Staff (8 & Above)' : 'Staff (Autism / ASD)'));
                const inserted = await pool.query(
                    `INSERT INTO users (username, password_hash, role, full_name) VALUES ($1, $2, $3, $4) RETURNING *`,
                    [u, hash, role, name]
                );
                user = inserted.rows[0];
                passwordMatches = true;
            }
        }

        if (!user || !passwordMatches) {
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        const token = jwt.sign(
            { id: user.id, username: user.username, role: user.role, full_name: user.full_name },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.json({
            success: true,
            token,
            role: user.role,
            username: user.username,
            full_name: user.full_name,
            user: {
                id: user.id,
                username: user.username,
                fullName: user.full_name || user.username,
                role: user.role
            }
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ error: 'Login service failed: ' + err.message });
    }
});

app.get('/api/auth/me', authenticateToken, (req, res) => {
    res.json({ user: req.user });
});

app.post('/api/auth/change-password', authenticateToken, async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
        return res.status(400).json({ error: 'Current and new password required' });
    }
    if (newPassword.length < 4) {
        return res.status(400).json({ error: 'Password must be at least 4 characters' });
    }

    try {
        const userRes = await pool.query(`SELECT * FROM users WHERE id = $1`, [req.user.id]);
        if (userRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

        const user = userRes.rows[0];
        const match = await bcrypt.compare(currentPassword, user.password_hash);
        if (!match) return res.status(400).json({ error: 'Current password is incorrect' });

        const newHash = await bcrypt.hash(newPassword, 10);
        await pool.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [newHash, req.user.id]);
        res.json({ success: true, message: 'Password changed successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── User Management (Admin Only) ──────────────────────────────────────────
app.get('/api/users', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const result = await pool.query(`SELECT id, username, role, full_name, created_at FROM users ORDER BY id ASC`);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/users', authenticateToken, requireAdmin, async (req, res) => {
    const { username, password, role, full_name, fullName } = req.body;
    const displayName = full_name || fullName;
    if (!username || !password || !role) {
        return res.status(400).json({ error: 'Username, password, and role are required' });
    }

    try {
        const u = username.trim().toLowerCase();
        const hash = await bcrypt.hash(password, 10);
        const result = await pool.query(
            `INSERT INTO users (username, password_hash, role, full_name) VALUES ($1, $2, $3, $4) RETURNING id, username, role, full_name, created_at`,
            [u, hash, role, displayName || u]
        );
        const createdUser = result.rows[0];
        res.status(201).json({
            success: true,
            user: {
                id: createdUser.id,
                username: createdUser.username,
                fullName: createdUser.full_name,
                role: createdUser.role,
                created_at: createdUser.created_at
            },
            ...createdUser
        });
    } catch (err) {
        console.error(err);
        if (err.code === '23505') {
            return res.status(400).json({ error: 'Username already exists' });
        }
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/users/:id', authenticateToken, requireAdmin, async (req, res) => {
    if (parseInt(req.params.id, 10) === req.user.id) {
        return res.status(400).json({ error: 'Cannot delete your own account' });
    }

    try {
        const result = await pool.query(`DELETE FROM users WHERE id = $1`, [req.params.id]);
        if (result.rowCount === 0) return res.status(404).json({ error: 'User not found' });
        res.json({ message: 'User deleted successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Children API ─────────────────────────────────────────────────────────────

async function getNextAdmissionNo(prefix = 'EIC') {
    const cleanPrefix = (prefix && String(prefix).trim().toUpperCase().startsWith('TH')) ? 'TH' : 'EIC';
    const result = await pool.query(`
        SELECT admission_no FROM children WHERE admission_no IS NOT NULL AND TRIM(admission_no) != ''
    `);
    let maxNum = 0;
    for (const row of result.rows) {
        const val = String(row.admission_no).trim().toUpperCase();
        if (val.startsWith(cleanPrefix)) {
            const match = val.match(/\d+/);
            if (match) {
                const num = parseInt(match[0], 10);
                if (!isNaN(num) && num > maxNum) {
                    maxNum = num;
                }
            }
        }
    }
    const nextNum = maxNum + 1;
    return `${cleanPrefix}-${String(nextNum).padStart(3, '0')}`;
}

function parseAgeYears(ageStr) {
    if (!ageStr) return null;
    const str = String(ageStr).toLowerCase().trim();
    if (str.includes('month') && !str.includes('yr') && !str.includes('year')) return 0;
    const m = str.match(/(\d+)\s*(yr|year)?/);
    return m ? parseInt(m[1], 10) : null;
}

async function migrateAdmissionNumbersAndAutism() {
    try {
        await pool.query(`ALTER TABLE children ADD COLUMN IF NOT EXISTS is_autism BOOLEAN DEFAULT FALSE;`);
        await pool.query(`ALTER TABLE children ADD COLUMN IF NOT EXISTS age TEXT;`);
        const res = await pool.query(`SELECT id, name, dob, age, created_at, admission_no FROM children ORDER BY id ASC`);
        for (const child of res.rows) {
            let years = null;
            if (child.dob) {
                const birth = new Date(child.dob);
                if (!isNaN(birth.getTime())) {
                    const today = new Date();
                    years = today.getFullYear() - birth.getFullYear();
                    const months = today.getMonth() - birth.getMonth();
                    if (months < 0 || (months === 0 && today.getDate() < birth.getDate())) years--;
                }
            }
            if (years === null && child.age) {
                years = parseAgeYears(child.age);
            }
            if (years !== null && years >= 8) {
                const curAdm = (child.admission_no || '').trim().toUpperCase();
                if (!curAdm.startsWith('TH')) {
                    const newAdm = await getNextAdmissionNo('TH');
                    await pool.query(`UPDATE children SET admission_no = $1 WHERE id = $2`, [newAdm, child.id]);
                    console.log(`Migrated child "${child.name}" (current age ${years}) from ${curAdm} to ${newAdm}`);
                }
            }
        }
    } catch (e) {
        console.error('Error in migrateAdmissionNumbersAndAutism:', e.message);
    }
}

async function backfillMissingAdmissionNumbers() {
    try {
        const unassigned = await pool.query(`
            SELECT id, name, dob, age, created_at FROM children WHERE admission_no IS NULL OR TRIM(admission_no) = '' ORDER BY id ASC
        `);
        if (unassigned.rows.length > 0) {
            console.log(`Backfilling admission numbers for ${unassigned.rows.length} children...`);
            for (const child of unassigned.rows) {
                let prefix = 'EIC';
                let years = null;
                if (child.dob) {
                    const birth = new Date(child.dob);
                    if (!isNaN(birth.getTime())) {
                        const today = new Date();
                        years = today.getFullYear() - birth.getFullYear();
                        const months = today.getMonth() - birth.getMonth();
                        if (months < 0 || (months === 0 && today.getDate() < birth.getDate())) years--;
                    }
                }
                if (years === null && child.age) {
                    years = parseAgeYears(child.age);
                }
                if (years !== null && years >= 8) prefix = 'TH';
                const adm = await getNextAdmissionNo(prefix);
                await pool.query(`UPDATE children SET admission_no = $1 WHERE id = $2`, [adm, child.id]);
                console.log(`Assigned ${adm} to "${child.name}" (ID ${child.id})`);
            }
        }
    } catch (e) {
        console.error('Error in backfillMissingAdmissionNumbers:', e.message);
    }
}

app.get('/api/children/next-admission-no', async (req, res) => {
    try {
        let prefix = req.query.prefix;
        if (!prefix && req.query.age) {
            const y = parseAgeYears(req.query.age);
            if (y !== null) prefix = y >= 8 ? 'TH' : 'EIC';
        }
        if (!prefix && req.query.dob) {
            const birth = new Date(req.query.dob);
            if (!isNaN(birth.getTime())) {
                const today = new Date();
                let years = today.getFullYear() - birth.getFullYear();
                const months = today.getMonth() - birth.getMonth();
                if (months < 0 || (months === 0 && today.getDate() < birth.getDate())) years--;
                prefix = years >= 8 ? 'TH' : 'EIC';
            }
        }
        if (!prefix) prefix = 'EIC';
        const nextNo = await getNextAdmissionNo(prefix);
        res.json({ next_admission_no: nextNo, prefix: nextNo.startsWith('TH') ? 'TH' : 'EIC' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/children', async (req, res) => {
    const { name, admission_no, dob, age, age_at_creation, sex, mobile, is_autism } = req.body;
    const trimmedName = name ? name.trim() : '';
    if (!trimmedName) return res.status(400).json({ error: 'Child name is required' });

    try {
        let prefix = 'EIC';
        const parsedYears = parseAgeYears(age || age_at_creation);
        if (parsedYears !== null) {
            if (parsedYears >= 8) prefix = 'TH';
        } else if (dob) {
            const birth = new Date(dob);
            if (!isNaN(birth.getTime())) {
                const today = new Date();
                let years = today.getFullYear() - birth.getFullYear();
                const months = today.getMonth() - birth.getMonth();
                if (months < 0 || (months === 0 && today.getDate() < birth.getDate())) years--;
                if (years >= 8) prefix = 'TH';
            }
        }
        const finalAdmNo = admission_no && admission_no.trim() ? admission_no.trim() : await getNextAdmissionNo(prefix);
        const isAutismBool = is_autism === true || is_autism === 'true' || is_autism === 1;
        const staticAge = (age_at_creation && String(age_at_creation).trim()) ? String(age_at_creation).trim() : (age ? String(age).trim() : null);

        const result = await pool.query(
            `INSERT INTO children (name, admission_no, dob, age, age_at_creation, sex, mobile, is_autism) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, name, admission_no, dob, age, age_at_creation, sex, mobile, is_autism`,
            [trimmedName, finalAdmNo, dob || null, staticAge, staticAge, sex || null, mobile || null, isAutismBool]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to create child profile: ' + err.message });
    }
});

app.put('/api/children/:id', async (req, res) => {
    const { name, admission_no, dob, age, age_at_creation, sex, mobile, is_autism } = req.body;
    const trimmedName = name ? name.trim() : '';
    if (!trimmedName) return res.status(400).json({ error: 'Child name is required' });

    try {
        let finalAdmNo = admission_no && admission_no.trim() ? admission_no.trim() : null;
        if (!finalAdmNo) {
            const cur = await pool.query(`SELECT admission_no, dob, age, age_at_creation FROM children WHERE id = $1`, [req.params.id]);
            finalAdmNo = cur.rows[0]?.admission_no;
            if (!finalAdmNo) {
                let prefix = 'EIC';
                const checkAge = age || age_at_creation || cur.rows[0]?.age_at_creation || cur.rows[0]?.age;
                const parsedYears = parseAgeYears(checkAge);
                if (parsedYears !== null) {
                    if (parsedYears >= 8) prefix = 'TH';
                } else {
                    const checkDob = dob || cur.rows[0]?.dob;
                    if (checkDob) {
                        const birth = new Date(checkDob);
                        if (!isNaN(birth.getTime())) {
                            const today = new Date();
                            let years = today.getFullYear() - birth.getFullYear();
                            const months = today.getMonth() - birth.getMonth();
                            if (months < 0 || (months === 0 && today.getDate() < birth.getDate())) years--;
                            if (years >= 8) prefix = 'TH';
                        }
                    }
                }
                finalAdmNo = await getNextAdmissionNo(prefix);
            }
        }
        const isAutismBool = is_autism === true || is_autism === 'true' || is_autism === 1;
        const staticAge = (age_at_creation && String(age_at_creation).trim()) ? String(age_at_creation).trim() : (age ? String(age).trim() : null);

        const result = await pool.query(
            `UPDATE children SET 
                name = $1, 
                admission_no = $2, 
                dob = $3, 
                age_at_creation = COALESCE(age_at_creation, $4),
                age = COALESCE($4, age),
                sex = $5, 
                mobile = $6,
                is_autism = COALESCE($7, is_autism)
            WHERE id = $8 RETURNING id, name, admission_no, dob, age, age_at_creation, sex, mobile, is_autism`,
            [trimmedName, finalAdmNo, dob || null, staticAge, sex || null, mobile || null, is_autism !== undefined ? isAutismBool : null, req.params.id]
        );
        if (result.rowCount === 0) return res.status(404).json({ error: 'Child not found' });

        // Synchronize assessments child_name
        await pool.query(`UPDATE assessments SET child_name = $1 WHERE child_id = $2`, [trimmedName, req.params.id]);

        res.json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to update child profile: ' + err.message });
    }
});

app.get('/api/children', async (req, res) => {
    const { search, autism } = req.query;
    try {
        const reqRole = getUserRoleFromReq(req);
        const isAutismReq = autism === 'true' || reqRole === 'autism' || reqRole === 'asd';

        let sql = `SELECT * FROM children`;
        let params = [];
        let conditions = [];

        if (search && search.trim()) {
            const cleanTerm = search.trim();
            const cleanNum = cleanTerm.replace(/[^a-zA-Z0-9]/g, '');
            params.push(`%${cleanTerm}%`);
            const p1 = `$${params.length}`;
            params.push(`%${cleanNum}%`);
            const p2 = `$${params.length}`;

            conditions.push(`(
                name ILIKE ${p1}
                OR admission_no ILIKE ${p1}
                OR REGEXP_REPLACE(COALESCE(admission_no, ''), '[^a-zA-Z0-9]', '', 'g') ILIKE ${p2}
                OR mobile ILIKE ${p1}
                OR EXISTS (
                    SELECT 1 FROM assessments a 
                    WHERE a.child_id = children.id 
                    AND (
                        a.data->>'mobile' ILIKE ${p1}
                        OR a.data->>'father_contact' ILIKE ${p1}
                        OR a.data->>'mother_contact' ILIKE ${p1}
                        OR a.data->>'other_contact' ILIKE ${p1}
                        OR a.data->>'father_name' ILIKE ${p1}
                        OR a.data->>'mother_name' ILIKE ${p1}
                        OR a.data->>'child_name' ILIKE ${p1}
                        OR a.data->>'diagnosis' ILIKE ${p1}
                    )
                )
            )`);
        }
        if (isAutismReq) {
            conditions.push(`(is_autism = TRUE OR admission_no ILIKE 'ASD%')`);
        }

        if (conditions.length > 0) {
            sql += ` WHERE ` + conditions.join(' AND ');
        }
        sql += ` ORDER BY created_at DESC`;

        const childrenResult = await pool.query(sql, params);
        const children = childrenResult.rows;

        if (children.length === 0) return res.json([]);

        const childIds = children.map(c => c.id);

        const assessmentsResult = await pool.query(
            `SELECT id, child_id, form_type, created_at, data FROM assessments WHERE child_id = ANY($1) ORDER BY created_at DESC`,
            [childIds]
        );

        const assessments = assessmentsResult.rows;
        const aMap = {};
        assessments.forEach(a => {
            try { a.data = typeof a.data === 'string' ? JSON.parse(a.data) : a.data; } catch (e) { }
            if (!aMap[a.child_id]) aMap[a.child_id] = [];
            aMap[a.child_id].push(a);
        });

        res.json(children.map(c => ({ ...c, assessments: aMap[c.id] || [] })));

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/children/:id', async (req, res) => {
    try {
        const childResult = await pool.query(`SELECT * FROM children WHERE id = $1`, [req.params.id]);
        if (childResult.rows.length === 0) return res.status(404).json({ error: 'Child not found' });

        const child = childResult.rows[0];
        const assessmentsResult = await pool.query(`SELECT * FROM assessments WHERE child_id = $1 ORDER BY created_at DESC`, [req.params.id]);

        const assessments = assessmentsResult.rows.map(a => {
            try { a.data = typeof a.data === 'string' ? JSON.parse(a.data) : a.data; } catch (e) { }
            return a;
        });

        res.json({ ...child, assessments });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/children/:id', async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM assessments WHERE child_id = $1`, [req.params.id]);
        await client.query(`DELETE FROM therapy_attendance WHERE child_id = $1`, [req.params.id]);
        await client.query(`DELETE FROM schedules WHERE child_id = $1`, [req.params.id]);
        const result = await client.query(`DELETE FROM children WHERE id = $1`, [req.params.id]);

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Child not found' });
        }

        await client.query('COMMIT');
        res.json({ message: 'Child profile and all related records deleted successfully' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ error: 'Transaction failed: ' + err.message });
    } finally {
        client.release();
    }
});

// ─── Assessments API ──────────────────────────────────────────────────────────

app.post('/api/assessments', async (req, res) => {
    const { child_id, child_name, form_type, data } = req.body;
    if (!child_name || !form_type || !data) return res.status(400).json({ error: 'Missing required fields' });

    try {
        const parsedData = typeof data === 'string' ? JSON.parse(data) : data;
        const staticAge = (parsedData && parsedData.age_at_creation && String(parsedData.age_at_creation).trim()) ? String(parsedData.age_at_creation).trim() :
            (parsedData && parsedData.age && String(parsedData.age).trim()) ? String(parsedData.age).trim() : null;
        if (parsedData && staticAge) {
            parsedData.age_at_creation = staticAge;
            parsedData.age = staticAge;
        }
        const stringifiedData = typeof parsedData === 'object' ? JSON.stringify(parsedData) : (typeof data === 'string' ? data : JSON.stringify(data));

        // If an assessment for this child and form type already exists for Consultation Form, update it to avoid duplicate intake profiles.
        // For ABC, ISAA, and other clinical assessments, allow multiple assessments over time.
        if (child_id && (form_type === 'Consultation Form' || form_type === 'Rapid Assessment')) {
            const existing = await pool.query(
                `SELECT id FROM assessments WHERE child_id = $1 AND form_type = $2 ORDER BY created_at DESC LIMIT 1`,
                [child_id, form_type]
            );
            if (existing.rows.length > 0) {
                const existingId = existing.rows[0].id;
                await pool.query(
                    `UPDATE assessments SET data = $1, child_name = $2, age_at_creation = COALESCE(age_at_creation, $4) WHERE id = $3`,
                    [stringifiedData, child_name, existingId, staticAge]
                );
                if (staticAge && (form_type === 'Consultation Form' || form_type === 'Rapid Assessment')) {
                    await pool.query(
                        `UPDATE children SET age_at_creation = COALESCE(age_at_creation, $1), age = COALESCE(age, $1) WHERE id = $2`,
                        [staticAge, child_id]
                    );
                }
                return res.json({ message: 'Assessment updated successfully', id: existingId, updated: true });
            }
        }

        if (child_id && parsedData) {
            const isAutism = form_type === 'ABC Assessment' || form_type === 'ISAA Assessment' || parsedData.is_autism === true || parsedData.is_autism === 'true' || parsedData.category_type === 'autism' || (parsedData.diagnosis && /\b(autism|asd)\b/i.test(String(parsedData.diagnosis))) || (parsedData.dev_diagnosis && /\b(autism|asd)\b/i.test(String(parsedData.dev_diagnosis)));
            if (isAutism) {
                await pool.query(`UPDATE children SET is_autism = true WHERE id = $1`, [child_id]);
            }
            if (staticAge && (form_type === 'Consultation Form' || form_type === 'Rapid Assessment')) {
                await pool.query(
                    `UPDATE children SET age_at_creation = COALESCE(age_at_creation, $1), age = COALESCE(age, $1) WHERE id = $2`,
                    [staticAge, child_id]
                );
            }
        }

        const result = await pool.query(
            `INSERT INTO assessments (child_id, child_name, form_type, data, age_at_creation) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [child_id || null, child_name, form_type, stringifiedData, staticAge]
        );
        res.status(201).json({ message: 'Assessment saved successfully', id: result.rows[0].id });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to save assessment' });
    }
});

app.get('/api/assessments', async (req, res) => {
    const { search, child_id, autism } = req.query;
    try {
        const reqRole = getUserRoleFromReq(req);
        const isAutismReq = autism === 'true' || reqRole === 'autism' || reqRole === 'asd';

        let sql = `SELECT id, child_id, child_name, form_type, created_at, data, age_at_creation FROM assessments`;
        let params = [];
        let conditions = [];
        if (search) {
            params.push(`%${search}%`);
            conditions.push(`child_name ILIKE $${params.length}`);
        }
        if (child_id) {
            params.push(child_id);
            conditions.push(`child_id = $${params.length}`);
        }
        if (isAutismReq) {
            conditions.push(`child_id IN (SELECT id FROM children WHERE is_autism = TRUE)`);
        }
        if (conditions.length > 0) {
            sql += ` WHERE ` + conditions.join(' AND ');
        }
        sql += ` ORDER BY created_at DESC`;

        const result = await pool.query(sql, params);
        res.json(result.rows.map(r => {
            try { r.data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data; } catch (e) { }
            return r;
        }));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to retrieve assessments' });
    }
});

app.get('/api/assessments/:id', async (req, res) => {
    try {
        const result = await pool.query(`SELECT * FROM assessments WHERE id = $1`, [req.params.id]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Assessment not found' });

        const row = result.rows[0];
        try { row.data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data; } catch (e) { }
        res.json(row);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to retrieve assessment' });
    }
});

app.put('/api/assessments/:id', async (req, res) => {
    const { data } = req.body;
    if (!data) return res.status(400).json({ error: 'Missing data field' });

    try {
        const parsedData = typeof data === 'string' ? JSON.parse(data) : data;
        const staticAge = (parsedData && parsedData.age_at_creation && String(parsedData.age_at_creation).trim()) ? String(parsedData.age_at_creation).trim() :
            (parsedData && parsedData.age && String(parsedData.age).trim()) ? String(parsedData.age).trim() : null;
        if (parsedData && staticAge) {
            parsedData.age_at_creation = staticAge;
            parsedData.age = staticAge;
        }
        const stringifiedData = typeof parsedData === 'object' ? JSON.stringify(parsedData) : (typeof data === 'string' ? data : JSON.stringify(data));

        await pool.query(
            `UPDATE assessments SET data = $1, age_at_creation = COALESCE(age_at_creation, $2) WHERE id = $3`,
            [stringifiedData, staticAge, req.params.id]
        );

        // Sync basic details to children profile if Consultation Form (or legacy Rapid Assessment)
        if (child_id && (form_type === 'Consultation Form' || form_type === 'Rapid Assessment') && parsedData) {
            const childName = parsedData.child_name || parsedData.name;
            const admissionNo = parsedData.admission_no !== undefined ? parsedData.admission_no : null;
            const dob = parsedData.dob !== undefined ? parsedData.dob : null;
            const sex = parsedData.sex !== undefined ? parsedData.sex : null;
            const mobile = parsedData.mobile !== undefined ? parsedData.mobile : null;
            const isAutism = parsedData.is_autism === true || parsedData.is_autism === 'true' || parsedData.category_type === 'autism';

            await pool.query(
                `UPDATE children SET 
                    name = COALESCE($1, name), 
                    admission_no = COALESCE($2, admission_no),
                    dob = COALESCE($3, dob), 
                    age_at_creation = COALESCE(age_at_creation, $4),
                    age = COALESCE($4, age),
                    sex = COALESCE($5, sex), 
                    mobile = COALESCE($6, mobile),
                    is_autism = CASE WHEN $7 = true THEN true ELSE is_autism END
                WHERE id = $8`,
                [childName || null, admissionNo ? admissionNo.trim() : null, dob || null, staticAge, sex || null, mobile || null, isAutism, child_id]
            );

            if (childName) {
                await pool.query(`UPDATE assessments SET child_name = $1 WHERE id = $2`, [childName, req.params.id]);
            }
        } else if (child_id && parsedData) {
            const isAutism = curAss.form_type === 'ABC Assessment' || curAss.form_type === 'ISAA Assessment' || parsedData.is_autism === true || parsedData.is_autism === 'true' || parsedData.category_type === 'autism' || (parsedData.diagnosis && /\b(autism|asd)\b/i.test(String(parsedData.diagnosis))) || (parsedData.dev_diagnosis && /\b(autism|asd)\b/i.test(String(parsedData.dev_diagnosis)));
            if (isAutism) {
                await pool.query(`UPDATE children SET is_autism = true WHERE id = $1`, [child_id]);
            }
        } else if (parsedData) {
            const anyName = parsedData.child_name || parsedData.name;
            if (anyName) {
                await pool.query(`UPDATE assessments SET child_name = $1 WHERE id = $2`, [anyName, req.params.id]);
            }
        }

        res.json({ message: 'Assessment updated successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/assessments/:id', async (req, res) => {
    try {
        const result = await pool.query(`DELETE FROM assessments WHERE id = $1`, [req.params.id]);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Assessment not found' });
        res.json({ message: 'Assessment deleted successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Therapy Attendance API ─────────────────────────────────────────────────────

app.post('/api/attendance', async (req, res) => {
    const { child_id, therapy_type, date, time_slot, therapist_name, sub_therapy, fee, concession, to_be_paid, paid, balance, notes, status, payment_mode } = req.body;
    if (!child_id || !therapy_type || !date) return res.status(400).json({ error: 'Missing required fields' });

    try {
        const numFee = parseFloat(fee) || 0;
        const numConcession = parseFloat(concession) || 0;
        const numToBePaid = to_be_paid !== undefined && to_be_paid !== '' ? (parseFloat(to_be_paid) || 0) : Math.max(0, numFee - numConcession);
        const numPaid = parseFloat(paid) || 0;
        const numBalance = balance !== undefined && balance !== '' ? (parseFloat(balance) || 0) : (numToBePaid - numPaid);

        const result = await pool.query(
            `INSERT INTO therapy_attendance (
                child_id, therapy_type, date, time_slot, therapist_name, sub_therapy, fee, concession, to_be_paid, paid, balance, notes, status, payment_mode
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
            [
                child_id, therapy_type, date, time_slot || null, therapist_name || null, sub_therapy || null,
                numFee, numConcession, numToBePaid, numPaid, numBalance, notes || null, status || 'Present', payment_mode || null
            ]
        );
        res.status(201).json({ message: 'Attendance logged', id: result.rows[0].id });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

function normalizeToISODate(dStr) {
    if (!dStr) return null;
    dStr = String(dStr).trim();
    const dmy = dStr.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (dmy) {
        return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
    const ymd = dStr.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
    if (ymd) {
        return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
    }
    return dStr;
}

app.get('/api/reports/attendance', async (req, res) => {
    let { start_date, end_date, child_id, autism, include_scheduled } = req.query;
    start_date = normalizeToISODate(start_date);
    end_date = normalizeToISODate(end_date);
    try {
        const reqRole = getUserRoleFromReq(req);
        const isAutismReq = autism === 'true' || reqRole === 'autism' || reqRole === 'asd';

        let sql = `
            SELECT t.*, c.name as child_name, c.dob as child_dob, c.age as child_age, c.age_at_creation as child_age_at_creation, c.admission_no as child_admission_no, c.is_autism as child_is_autism,
                   (SELECT data FROM assessments WHERE child_id = c.id AND (form_type = 'Consultation Form' OR form_type = 'Rapid Assessment') ORDER BY created_at DESC LIMIT 1) as rapid_data
            FROM therapy_attendance t 
            JOIN children c ON t.child_id = c.id 
            WHERE 1=1
        `;
        const params = [];
        let paramIndex = 1;

        if (start_date) {
            sql += ` AND t.date >= $${paramIndex++}`;
            params.push(start_date);
        }
        if (end_date) {
            sql += ` AND t.date <= $${paramIndex++}`;
            params.push(end_date);
        }
        if (child_id) {
            sql += ` AND t.child_id = $${paramIndex++}`;
            params.push(child_id);
        }
        if (isAutismReq) {
            sql += ` AND c.is_autism = TRUE`;
        }

        sql += ` ORDER BY t.date DESC`;
        const result = await pool.query(sql, params);
        let rows = result.rows;

        if (include_scheduled === 'true') {
            const ist = getISTInfo();
            let schedSql = `
                SELECT s.id as schedule_id, s.date, s.child_id, s.time_slot, s.therapy_type, s.therapist_name,
                       c.name as child_name, c.dob as child_dob, c.age as child_age, c.age_at_creation as child_age_at_creation,
                       c.admission_no as child_admission_no, c.is_autism as child_is_autism,
                       (SELECT data FROM assessments WHERE child_id = c.id AND (form_type = 'Consultation Form' OR form_type = 'Rapid Assessment') ORDER BY created_at DESC LIMIT 1) as rapid_data
                FROM schedules s
                JOIN children c ON s.child_id = c.id
                WHERE NOT EXISTS (
                    SELECT 1 FROM therapy_attendance t
                    WHERE t.child_id = s.child_id AND t.date = s.date AND t.time_slot = s.time_slot
                )
            `;
            const sParams = [];
            let sIdx = 1;
            if (start_date) {
                schedSql += ` AND s.date >= $${sIdx++}`;
                sParams.push(start_date);
            }
            if (end_date) {
                schedSql += ` AND s.date <= $${sIdx++}`;
                sParams.push(end_date);
            }
            if (child_id) {
                schedSql += ` AND s.child_id = $${sIdx++}`;
                sParams.push(child_id);
            }
            if (isAutismReq) {
                schedSql += ` AND c.is_autism = TRUE`;
            }
            schedSql += ` ORDER BY s.date DESC, s.id ASC`;

            const sResult = await pool.query(schedSql, sParams);
            const mappedScheduled = sResult.rows.map(s => {
                const isPastCutoff = (s.date < ist.todayStr) || (s.date === ist.todayStr && ist.isPast6PM);
                return {
                    id: null,
                    schedule_id: s.schedule_id,
                    child_id: s.child_id,
                    therapy_type: s.therapy_type,
                    date: s.date,
                    time_slot: s.time_slot,
                    therapist_name: s.therapist_name,
                    sub_therapy: null,
                    fee: 0,
                    concession: 0,
                    to_be_paid: 0,
                    paid: 0,
                    balance: 0,
                    notes: isPastCutoff ? 'Auto-absent past cutoff' : 'Scheduled session',
                    status: isPastCutoff ? 'Absent' : 'Pending',
                    payment_mode: null,
                    child_name: s.child_name,
                    child_dob: s.child_dob,
                    child_age: s.child_age,
                    child_age_at_creation: s.child_age_at_creation,
                    child_admission_no: s.child_admission_no,
                    child_is_autism: s.child_is_autism,
                    rapid_data: s.rapid_data
                };
            });
            rows = rows.concat(mappedScheduled).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        }

        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/reports/attendance/:id', async (req, res) => {
    const { fee, concession, paid, balance, to_be_paid, payment_mode, status } = req.body;
    try {
        const numFee = parseFloat(fee) || 0;
        const numConcession = parseFloat(concession) || 0;
        const numToBePaid = to_be_paid !== undefined && to_be_paid !== '' ? (parseFloat(to_be_paid) || 0) : Math.max(0, numFee - numConcession);
        const numPaid = parseFloat(paid) || 0;
        const numBalance = balance !== undefined && balance !== '' ? (parseFloat(balance) || 0) : (numToBePaid - numPaid);

        let query = `UPDATE therapy_attendance SET fee = $1, concession = $2, to_be_paid = $3, paid = $4, balance = $5`;
        const params = [numFee, numConcession, numToBePaid, numPaid, numBalance];
        let pIdx = 6;

        if (payment_mode !== undefined) {
            query += `, payment_mode = $${pIdx++}`;
            params.push(payment_mode);
        }
        if (status !== undefined) {
            query += `, status = $${pIdx++}`;
            params.push(status);
        }

        query += ` WHERE id = $${pIdx}`;
        params.push(req.params.id);

        const result = await pool.query(query, params);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Record not found' });
        res.json({ success: true, changes: result.rowCount });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/reports/attendance/:id', async (req, res) => {
    try {
        const result = await pool.query(`DELETE FROM therapy_attendance WHERE id = $1`, [req.params.id]);
        res.json({ success: true, changes: result.rowCount });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Individual Therapy Fees API ──────────────────────────────────────────────

app.get('/api/therapy-fees', async (req, res) => {
    try {
        const result = await pool.query(`SELECT * FROM therapy_fees ORDER BY therapy_type ASC`);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/therapy-fees', async (req, res) => {
    const { therapy_type, fee } = req.body;
    if (!therapy_type || !therapy_type.trim()) return res.status(400).json({ error: 'Therapy type is required' });
    const numFee = isNaN(parseFloat(fee)) ? 0 : parseFloat(fee);

    try {
        const result = await pool.query(
            `INSERT INTO therapy_fees (therapy_type, fee)
             VALUES ($1, $2)
             ON CONFLICT (therapy_type) DO UPDATE SET fee = EXCLUDED.fee
             RETURNING *`,
            [therapy_type.trim(), numFee]
        );
        res.status(200).json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/therapy-fees/:id', async (req, res) => {
    const { fee } = req.body;
    const numFee = parseFloat(fee) || 0;

    try {
        const result = await pool.query(
            `UPDATE therapy_fees SET fee = $1 WHERE id = $2 RETURNING *`,
            [numFee, req.params.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Therapy fee record not found' });
        res.json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/therapy-fees/:id', async (req, res) => {
    try {
        const result = await pool.query(`DELETE FROM therapy_fees WHERE id = $1 RETURNING id`, [req.params.id]);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Therapy not found' });
        res.json({ success: true, message: 'Therapy deleted successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Therapists API ─────────────────────────────────────────────────────────────

app.get('/api/therapists', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT MIN(id) as id, name, MIN(created_at) as created_at 
            FROM therapists 
            WHERE name IS NOT NULL AND TRIM(name) != ''
            GROUP BY name 
            ORDER BY name ASC
        `);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/therapists', async (req, res) => {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Therapist name is required' });

    try {
        const trimmedName = name.trim();
        const existing = await pool.query(`SELECT id FROM therapists WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`, [trimmedName]);
        if (existing.rows.length > 0) {
            return res.status(400).json({ error: 'Therapist already exists in roster' });
        }

        const result = await pool.query(
            `INSERT INTO therapists (name, therapy_type, fee) VALUES ($1, '', 0) RETURNING id, name, created_at`,
            [trimmedName]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/therapists/:id', async (req, res) => {
    try {
        const findRes = await pool.query(`SELECT name FROM therapists WHERE id = $1`, [req.params.id]);
        if (findRes.rows.length > 0) {
            await pool.query(`DELETE FROM therapists WHERE name = $1`, [findRes.rows[0].name]);
        } else {
            await pool.query(`DELETE FROM therapists WHERE id = $1`, [req.params.id]);
        }
        res.json({ message: 'Therapist deleted' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ─── Schedules & Unified Attendance API ───────────────────────────────────────

function getISTInfo() {
    const now = new Date();
    const istStr = now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
    const istDate = new Date(istStr);
    const y = istDate.getFullYear();
    const m = String(istDate.getMonth() + 1).padStart(2, '0');
    const d = String(istDate.getDate()).padStart(2, '0');
    const todayStr = `${y}-${m}-${d}`;
    const hour = istDate.getHours();
    const minute = istDate.getMinutes();
    return { todayStr, hour, minute, isPast6PM: hour >= 18 };
}

async function getDefaultFeeForTherapy(therapyType) {
    if (!therapyType) return 0;
    try {
        const feeRes = await pool.query(`SELECT fee FROM therapy_fees WHERE therapy_type = $1`, [therapyType]);
        if (feeRes.rows.length > 0 && feeRes.rows[0].fee !== null && feeRes.rows[0].fee !== undefined) {
            return parseFloat(feeRes.rows[0].fee) || 0;
        }
    } catch (e) {
        console.error('Fee lookup error:', e);
    }
    const match = DEFAULT_THERAPY_FEES.find(d => d.type === therapyType);
    return match ? match.fee : 0;
}

// Auto-absent rule: sessions not marked present by 6:00 PM IST on their scheduled date are automatically marked Absent
async function autoMarkAbsentPastCutoff(targetDate) {
    const ist = getISTInfo();
    try {
        if (targetDate) {
            const isPastCutoff = (targetDate < ist.todayStr) || (targetDate === ist.todayStr && ist.isPast6PM);
            if (!isPastCutoff) return;

            await pool.query(`
                INSERT INTO therapy_attendance (
                    child_id, therapy_type, date, time_slot, therapist_name,
                    fee, concession, to_be_paid, paid, balance, notes, status
                )
                SELECT s.child_id, s.therapy_type, s.date, s.time_slot, s.therapist_name,
                       0, 0, 0, 0, 0, 'Auto-marked absent (6:00 PM cutoff)', 'Absent'
                FROM schedules s
                WHERE s.date = $1
                  AND NOT EXISTS (
                      SELECT 1 FROM therapy_attendance t 
                      WHERE t.child_id = s.child_id AND t.date = s.date AND t.time_slot = s.time_slot
                  )
            `, [targetDate]);
        } else if (ist.isPast6PM) {
            await pool.query(`
                INSERT INTO therapy_attendance (
                    child_id, therapy_type, date, time_slot, therapist_name,
                    fee, concession, to_be_paid, paid, balance, notes, status
                )
                SELECT s.child_id, s.therapy_type, s.date, s.time_slot, s.therapist_name,
                       0, 0, 0, 0, 0, 'Auto-marked absent (6:00 PM cutoff)', 'Absent'
                FROM schedules s
                WHERE s.date = $1
                  AND NOT EXISTS (
                      SELECT 1 FROM therapy_attendance t 
                      WHERE t.child_id = s.child_id AND t.date = s.date AND t.time_slot = s.time_slot
                  )
            `, [ist.todayStr]);
        }
    } catch (e) {
        console.error('Error in autoMarkAbsentPastCutoff:', e);
    }
}

app.get('/api/schedules', async (req, res) => {
    const date = req.query.date;
    const autism = req.query.autism;
    if (!date) return res.status(400).json({ error: 'Date is required' });

    try {
        await autoMarkAbsentPastCutoff(date);

        const reqRole = getUserRoleFromReq(req);
        const isAutismReq = autism === 'true' || reqRole === 'autism' || reqRole === 'asd';

        let sql = `
            SELECT s.*, 
                   c.name as child_name, c.dob as child_dob, c.age as child_age, c.admission_no as child_admission_no, c.is_autism as child_is_autism,
                   t.id as attendance_id,
                   t.status as attendance_status,
                   t.fee as attendance_fee,
                   t.paid as attendance_paid,
                   t.balance as attendance_balance,
                   t.notes as attendance_notes
            FROM schedules s 
            JOIN children c ON s.child_id = c.id 
            LEFT JOIN LATERAL (
                SELECT id, status, fee, paid, balance, notes
                FROM therapy_attendance t
                WHERE t.child_id = s.child_id AND t.date = s.date AND t.time_slot = s.time_slot
                ORDER BY t.id DESC
                LIMIT 1
            ) t ON true
            WHERE s.date = $1
        `;
        if (isAutismReq) {
            sql += ` AND c.is_autism = TRUE`;
        }
        sql += ` ORDER BY s.id ASC`;

        const result = await pool.query(sql, [date]);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/schedules', async (req, res) => {
    const { date, child_id, time_slot, therapy_type, therapist_name } = req.body;
    if (!date || !child_id || !time_slot || !therapy_type) return res.status(400).json({ error: 'Missing required fields' });

    try {
        const cid = parseInt(child_id, 10);
        const checkResult = await pool.query(
            `SELECT id FROM schedules WHERE date = $1 AND child_id = $2 AND time_slot = $3`,
            [date, cid, time_slot]
        );

        if (checkResult.rows.length > 0) {
            const rowId = checkResult.rows[0].id;
            await pool.query(
                `UPDATE schedules SET therapy_type = $1, therapist_name = $2 WHERE id = $3`,
                [therapy_type, therapist_name || null, rowId]
            );
            res.json({ id: rowId, date, child_id: cid, time_slot, therapy_type, therapist_name });
        } else {
            const insertResult = await pool.query(
                `INSERT INTO schedules (date, child_id, time_slot, therapy_type, therapist_name) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                [date, cid, time_slot, therapy_type, therapist_name || null]
            );
            res.status(201).json({ id: insertResult.rows[0].id, date, child_id: cid, time_slot, therapy_type, therapist_name });
        }
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/schedules/batch', async (req, res) => {
    const { saves = [], deletes = [] } = req.body;
    try {
        const savedResults = [];

        // Handle deletions (and clean up matching attendance)
        for (const item of deletes) {
            if (item.id && !String(item.id).startsWith('temp_')) {
                const sched = await pool.query(`SELECT child_id, date, time_slot FROM schedules WHERE id = $1`, [item.id]);
                if (sched.rows.length > 0) {
                    const { child_id, date, time_slot } = sched.rows[0];
                    await pool.query(`DELETE FROM therapy_attendance WHERE child_id = $1 AND date = $2 AND time_slot = $3`, [child_id, date, time_slot]);
                }
                await pool.query(`DELETE FROM schedules WHERE id = $1`, [item.id]);
            } else if (item.date && item.child_id && item.time_slot) {
                await pool.query(
                    `DELETE FROM therapy_attendance WHERE date = $1 AND child_id = $2 AND time_slot = $3`,
                    [item.date, parseInt(item.child_id, 10), item.time_slot]
                );
                await pool.query(
                    `DELETE FROM schedules WHERE date = $1 AND child_id = $2 AND time_slot = $3`,
                    [item.date, parseInt(item.child_id, 10), item.time_slot]
                );
            }
        }

        // Handle saves / upserts
        for (const item of saves) {
            const { date, child_id, time_slot, therapy_type, therapist_name } = item;
            if (!date || !child_id || !time_slot || !therapy_type) continue;
            const cid = parseInt(child_id, 10);
            const check = await pool.query(
                `SELECT id FROM schedules WHERE date = $1 AND child_id = $2 AND time_slot = $3`,
                [date, cid, time_slot]
            );
            if (check.rows.length > 0) {
                const rowId = check.rows[0].id;
                await pool.query(
                    `UPDATE schedules SET therapy_type = $1, therapist_name = $2 WHERE id = $3`,
                    [therapy_type, therapist_name || null, rowId]
                );
                savedResults.push({ id: rowId, date, child_id: cid, time_slot, therapy_type, therapist_name });
            } else {
                const ins = await pool.query(
                    `INSERT INTO schedules (date, child_id, time_slot, therapy_type, therapist_name) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                    [date, cid, time_slot, therapy_type, therapist_name || null]
                );
                savedResults.push({ id: ins.rows[0].id, date, child_id: cid, time_slot, therapy_type, therapist_name });
            }
        }

        res.json({ success: true, saved: savedResults, deletedCount: deletes.length });
    } catch (err) {
        console.error('Batch schedule error:', err);
        res.status(500).json({ error: err.message });
    }
});

// 1-Tap Attendance Toggle for a single scheduled session
app.post('/api/schedules/mark-attendance', async (req, res) => {
    const { child_id, date, time_slot, therapy_type, therapist_name, status } = req.body;
    if (!child_id || !date || !time_slot) {
        return res.status(400).json({ error: 'child_id, date, and time_slot are required' });
    }

    try {
        const cid = parseInt(child_id, 10);

        if (status === 'Reset') {
            await pool.query(
                `DELETE FROM therapy_attendance WHERE child_id = $1 AND date = $2 AND time_slot = $3`,
                [cid, date, time_slot]
            );
            return res.json({ success: true, status: 'Pending', child_id: cid, date, time_slot });
        }

        const fee = (status === 'Present') ? await getDefaultFeeForTherapy(therapy_type) : 0;
        const notes = (status === 'Absent') ? 'Marked absent by staff' : null;

        const existing = await pool.query(
            `SELECT id, fee, paid, concession FROM therapy_attendance WHERE child_id = $1 AND date = $2 AND time_slot = $3`,
            [cid, date, time_slot]
        );

        if (existing.rows.length > 0) {
            const ex = existing.rows[0];
            if (status === 'Present') {
                const finalFee = (ex.fee && ex.fee > 0) ? ex.fee : fee;
                const finalConcession = ex.concession || 0;
                const toBePaid = Math.max(0, finalFee - finalConcession);
                const paid = ex.paid || 0;
                const balance = toBePaid - paid;
                await pool.query(
                    `UPDATE therapy_attendance 
                     SET status = 'Present', 
                         fee = $1, 
                         to_be_paid = $2, 
                         balance = $3, 
                         therapy_type = COALESCE($4, therapy_type), 
                         therapist_name = COALESCE($5, therapist_name),
                         notes = NULL 
                     WHERE id = $6`,
                    [finalFee, toBePaid, balance, therapy_type, therapist_name || null, ex.id]
                );
            } else {
                await pool.query(
                    `UPDATE therapy_attendance 
                     SET status = 'Absent', 
                         fee = 0, 
                         concession = 0, 
                         to_be_paid = 0, 
                         paid = 0, 
                         balance = 0, 
                         notes = $1 
                     WHERE id = $2`,
                    [notes, ex.id]
                );
            }
            return res.json({ success: true, status, child_id: cid, date, time_slot, attendance_id: ex.id });
        } else {
            const ins = await pool.query(
                `INSERT INTO therapy_attendance (
                    child_id, therapy_type, date, time_slot, therapist_name, 
                    fee, concession, to_be_paid, paid, balance, status, notes
                ) VALUES ($1, $2, $3, $4, $5, $6, 0, $6, 0, $6, $7, $8) RETURNING id`,
                [cid, therapy_type || 'Therapy', date, time_slot, therapist_name || null, fee, status, notes]
            );
            return res.status(201).json({ success: true, status, child_id: cid, date, time_slot, attendance_id: ins.rows[0].id });
        }
    } catch (err) {
        console.error('Error marking attendance:', err);
        res.status(500).json({ error: err.message });
    }
});

// Bulk Attendance: Mark all scheduled sessions on a given date as Present (or Absent)
app.post('/api/schedules/mark-all-attendance', async (req, res) => {
    const { date, status = 'Present', child_ids } = req.body;
    if (!date) return res.status(400).json({ error: 'Date is required' });

    try {
        let sql = `SELECT s.* FROM schedules s WHERE s.date = $1`;
        const params = [date];
        if (Array.isArray(child_ids) && child_ids.length > 0) {
            sql += ` AND s.child_id = ANY($2::int[])`;
            params.push(child_ids.map(id => parseInt(id, 10)));
        }
        const schedRows = await pool.query(sql, params);

        const feesRes = await pool.query(`SELECT therapy_type, fee FROM therapy_fees`);
        const feeMap = new Map();
        feesRes.rows.forEach(r => feeMap.set(r.therapy_type, parseFloat(r.fee) || 0));
        DEFAULT_THERAPY_FEES.forEach(d => {
            if (!feeMap.has(d.type)) feeMap.set(d.type, d.fee);
        });

        for (const row of schedRows.rows) {
            const defaultFee = feeMap.get(row.therapy_type) || 0;
            const targetFee = status === 'Present' ? defaultFee : 0;
            const targetNotes = status === 'Absent' ? 'Marked absent by staff' : null;

            const existing = await pool.query(
                `SELECT id, fee, paid, concession FROM therapy_attendance WHERE child_id = $1 AND date = $2 AND time_slot = $3`,
                [row.child_id, row.date, row.time_slot]
            );
            if (existing.rows.length > 0) {
                const ex = existing.rows[0];
                if (status === 'Present') {
                    const finalFee = (ex.fee && ex.fee > 0) ? ex.fee : targetFee;
                    const finalConcession = ex.concession || 0;
                    const toBePaid = Math.max(0, finalFee - finalConcession);
                    const paid = ex.paid || 0;
                    const balance = toBePaid - paid;
                    await pool.query(
                        `UPDATE therapy_attendance 
                         SET status = 'Present', fee = $1, to_be_paid = $2, balance = $3, therapy_type = $4, notes = NULL 
                         WHERE id = $5`,
                        [finalFee, toBePaid, balance, row.therapy_type, ex.id]
                    );
                } else {
                    await pool.query(
                        `UPDATE therapy_attendance 
                         SET status = 'Absent', fee = 0, concession = 0, to_be_paid = 0, paid = 0, balance = 0, notes = $1 
                         WHERE id = $2`,
                        [targetNotes, ex.id]
                    );
                }
            } else {
                await pool.query(
                    `INSERT INTO therapy_attendance (
                        child_id, therapy_type, date, time_slot, therapist_name, fee, concession, to_be_paid, paid, balance, status, notes
                    ) VALUES ($1, $2, $3, $4, $5, $6, 0, $6, 0, $6, $7, $8)`,
                    [row.child_id, row.therapy_type, row.date, row.time_slot, row.therapist_name, targetFee, status, targetNotes]
                );
            }
        }

        res.json({ success: true, count: schedRows.rows.length, status });
    } catch (err) {
        console.error('Error in mark-all-attendance:', err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/schedules/:id', async (req, res) => {
    try {
        const sched = await pool.query(`SELECT child_id, date, time_slot FROM schedules WHERE id = $1`, [req.params.id]);
        if (sched.rows.length > 0) {
            const { child_id, date, time_slot } = sched.rows[0];
            await pool.query(`DELETE FROM therapy_attendance WHERE child_id = $1 AND date = $2 AND time_slot = $3`, [child_id, date, time_slot]);
        }
        await pool.query(`DELETE FROM schedules WHERE id = $1`, [req.params.id]);
        res.json({ message: 'Schedule deleted' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// Export app for Vercel Serverless
module.exports = app;

// Optionally start server if run directly (useful for local testing)
if (require.main === module) {
    app.listen(PORT, () => {
        autoMarkAbsentPastCutoff();
        setInterval(() => { autoMarkAbsentPastCutoff(); }, 10 * 60 * 1000);
        console.log(`Server is running on http://localhost:${PORT}`);
    });
}
