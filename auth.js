// auth.js - аутентификация и JWT токены
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const pool = require('./database');

const JWT_SECRET = 'your-secret-key-here'; // В продакшене используйте переменные окружения

// Генерация JWT токена
function generateToken(userId) {
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn: '24h' });
}

// Проверка JWT токена
function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (error) {
    return null;
  }
}

// Middleware для проверки аутентификации
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({ error: 'Токен доступа отсутствует' });
  }

  const decoded = verifyToken(token);
  if (!decoded) {
    return res.status(403).json({ error: 'Неверный или просроченный токен' });
  }

  try {
    const userResult = await pool.query(
      'SELECT id, username, email, department FROM users WHERE id = $1',
      [decoded.userId]
    );
    
    if (userResult.rows.length === 0) {
      return res.status(403).json({ error: 'Пользователь не найден' });
    }

    req.user = userResult.rows[0];
    next();
  } catch (error) {
    res.status(500).json({ error: 'Ошибка сервера' });
  }
}

// Хеширование пароля
async function hashPassword(password) {
  const saltRounds = 10;
  return await bcrypt.hash(password, saltRounds);
}

// Проверка пароля
async function checkPassword(password, hashedPassword) {
  return await bcrypt.compare(password, hashedPassword);
}

module.exports = {
  generateToken,
  verifyToken,
  authenticateToken,
  hashPassword,
  checkPassword
};