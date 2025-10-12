const express = require('express');
const cors = require('cors');
const path = require('path');
const http = require('http');
const pool = require('./database');
const { authenticateToken, generateToken, hashPassword, checkPassword } = require('./auth');
const { setupSocket } = require('./socketHandler');
const { NotificationService } = require('./notificationService');

const app = express();
const PORT = 3000;

// 🔧 Создаем HTTP сервер для Socket.io
const server = http.createServer(app);

// 🔧 Инициализируем WebSocket
const io = setupSocket(server);

// Сохраняем io в app для доступа в маршрутах
app.set('io', io);

// 🔧 CORS и статические файлы
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));

// 📍 Обслуживаем тестовую страницу
app.get('/test', (req, res) => {
  res.sendFile(path.join(__dirname, 'test.html'));
});

// 📍 Публичные маршруты (не требуют аутентификации)
app.get('/', (req, res) => {
  res.json({ 
    message: '🚀 Сервер корпоративного мессенджера работает!',
    features: ['REST API', 'WebSocket Real-time', 'JWT Auth', 'PostgreSQL', 'Уведомления', 'Реакции'],
    endpoints: {
      public: ['/api/auth/register', '/api/auth/login', '/api/debug/db', '/test'],
      protected: ['/api/users', '/api/chats', '/api/messages', '/api/notifications'],
      websocket: 'Подключитесь через Socket.io с токеном'
    }
  });
});

// 🔐 Регистрация нового пользователя
app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, email, password, department } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Все поля обязательны для заполнения' });
    }

    const existingUser = await pool.query(
      'SELECT id FROM users WHERE email = $1 OR username = $2',
      [email, username]
    );

    if (existingUser.rows.length > 0) {
      return res.status(400).json({ error: 'Пользователь с таким email или именем уже существует' });
    }

    const hashedPassword = await hashPassword(password);

    const result = await pool.query(
      'INSERT INTO users (username, email, password, department) VALUES ($1, $2, $3, $4) RETURNING id, username, email, department',
      [username, email, hashedPassword, department]
    );

    const user = result.rows[0];
    const token = generateToken(user.id);

    res.status(201).json({
      message: 'Пользователь успешно зарегистрирован',
      user,
      token
    });
  } catch (error) {
    console.error('Ошибка регистрации:', error);
    res.status(500).json({ error: 'Ошибка сервера при регистрации' });
  }
});

// 🔐 Вход пользователя
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email и пароль обязательны' });
    }

    const userResult = await pool.query(
      'SELECT * FROM users WHERE email = $1',
      [email]
    );

    if (userResult.rows.length === 0) {
      return res.status(401).json({ error: 'Неверный email или пароль' });
    }

    const user = userResult.rows[0];

    const isPasswordValid = await checkPassword(password, user.password);
    if (!isPasswordValid) {
      return res.status(401).json({ error: 'Неверный email или пароль' });
    }

    const token = generateToken(user.id);

    res.json({
      message: 'Вход выполнен успешно',
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        department: user.department
      },
      token
    });
  } catch (error) {
    console.error('Ошибка входа:', error);
    res.status(500).json({ error: 'Ошибка сервера при входе' });
  }
});

// 📍 Защищенные маршруты

app.get('/api/users/me', authenticateToken, (req, res) => {
  res.json({ user: req.user });
});

app.get('/api/users', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, username, email, department, created_at FROM users ORDER BY username'
    );
    res.json({ users: result.rows });
  } catch (error) {
    console.error('Ошибка получения пользователей:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/chats', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.*, u.username as created_by_name,
      (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) as message_count,
      (SELECT text FROM messages WHERE chat_id = c.id ORDER BY created_at DESC LIMIT 1) as last_message
      FROM chats c 
      LEFT JOIN users u ON c.created_by = u.id 
      ORDER BY c.created_at DESC
    `);
    res.json({ chats: result.rows });
  } catch (error) {
    console.error('Ошибка получения чатов:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.post('/api/chats', authenticateToken, async (req, res) => {
  try {
    const { name, type } = req.body;
    const created_by = req.user.id;

    if (!name) {
      return res.status(400).json({ error: 'Название чата обязательно' });
    }

    const result = await pool.query(
      'INSERT INTO chats (name, type, created_by) VALUES ($1, $2, $3) RETURNING *',
      [name, type || 'department', created_by]
    );

    // Уведомляем через WebSocket о новом чате
    const io = req.app.get('io');
    io.emit('new_chat', { chat: result.rows[0] });

    res.status(201).json({ chat: result.rows[0] });
  } catch (error) {
    console.error('Ошибка создания чата:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/chats/:chatId/messages', authenticateToken, async (req, res) => {
  try {
    const { chatId } = req.params;

    const result = await pool.query(`
      SELECT m.*, u.username 
      FROM messages m 
      JOIN users u ON m.user_id = u.id 
      WHERE m.chat_id = $1 
      ORDER BY m.created_at
    `, [chatId]);

    res.json({ messages: result.rows });
  } catch (error) {
    console.error('Ошибка получения сообщений:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.post('/api/chats/:chatId/messages', authenticateToken, async (req, res) => {
  try {
    const { chatId } = req.params;
    const { text } = req.body;
    const user_id = req.user.id;

    if (!text || text.trim() === '') {
      return res.status(400).json({ error: 'Текст сообщения не может быть пустым' });
    }

    const chatResult = await pool.query('SELECT id FROM chats WHERE id = $1', [chatId]);
    if (chatResult.rows.length === 0) {
      return res.status(404).json({ error: 'Чат не найден' });
    }

    const result = await pool.query(
      'INSERT INTO messages (chat_id, user_id, text) VALUES ($1, $2, $3) RETURNING *',
      [chatId, user_id, text.trim()]
    );

    const messageResult = await pool.query(`
      SELECT m.*, u.username 
      FROM messages m 
      JOIN users u ON m.user_id = u.id 
      WHERE m.id = $1
    `, [result.rows[0].id]);

    const message = messageResult.rows[0];

    // Отправляем через WebSocket
    const io = req.app.get('io');
    io.to(`chat_${chatId}`).emit('new_message', {
      message,
      user: req.user
    });

    res.status(201).json({ message });
  } catch (error) {
    console.error('Ошибка отправки сообщения:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// 🆕 ДОБАВЛЕНО: Уведомления
app.get('/api/notifications', authenticateToken, async (req, res) => {
  try {
    const notifications = await NotificationService.getUserNotifications(req.user.id);
    res.json({ notifications });
  } catch (error) {
    console.error('Ошибка получения уведомлений:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.put('/api/notifications/:id/read', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const notification = await NotificationService.markAsRead(id, req.user.id);
    
    if (!notification) {
      return res.status(404).json({ error: 'Уведомление не найдено' });
    }
    
    res.json({ notification });
  } catch (error) {
    console.error('Ошибка обновления уведомления:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// 🆕 ДОБАВЛЕНО: Реакции на сообщения
app.get('/api/messages/:messageId/reactions', authenticateToken, async (req, res) => {
  try {
    const { messageId } = req.params;
    
    const reactions = await pool.query(`
      SELECT mr.*, u.username 
      FROM message_reactions mr
      JOIN users u ON mr.user_id = u.id
      WHERE mr.message_id = $1
      ORDER BY mr.created_at
    `, [messageId]);
    
    res.json({ reactions: reactions.rows });
  } catch (error) {
    console.error('Ошибка получения реакций:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// 🆕 ДОБАВЛЕНО: Поиск сообщений
app.get('/api/chats/:chatId/search', authenticateToken, async (req, res) => {
  try {
    const { chatId } = req.params;
    const { query } = req.query;
    
    if (!query || query.trim().length < 2) {
      return res.status(400).json({ error: 'Поисковый запрос должен содержать минимум 2 символа' });
    }
    
    const searchResult = await pool.query(`
      SELECT m.*, u.username 
      FROM messages m
      JOIN users u ON m.user_id = u.id
      WHERE m.chat_id = $1 AND m.text ILIKE $2
      ORDER BY m.created_at DESC
      LIMIT 50
    `, [chatId, `%${query}%`]);
    
    res.json({ 
      results: searchResult.rows,
      query: query.trim()
    });
  } catch (error) {
    console.error('Ошибка поиска:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// 🆕 ДОБАВЛЕНО: Статистика чата
app.get('/api/chats/:chatId/stats', authenticateToken, async (req, res) => {
  try {
    const { chatId } = req.params;
    
    const stats = await pool.query(`
      SELECT 
        COUNT(m.id) as total_messages,
        COUNT(DISTINCT m.user_id) as active_users,
        MIN(m.created_at) as first_message_date,
        MAX(m.created_at) as last_message_date,
        (SELECT username FROM users u 
         JOIN messages m2 ON u.id = m2.user_id 
         WHERE m2.chat_id = $1 
         GROUP BY u.id, u.username 
         ORDER BY COUNT(m2.id) DESC 
         LIMIT 1) as most_active_user
      FROM messages m
      WHERE m.chat_id = $1
    `, [chatId]);
    
    res.json({ stats: stats.rows[0] });
  } catch (error) {
    console.error('Ошибка получения статистики:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// 🆕 ДОБАВЛЕНО: Системные сообщения
app.post('/api/chats/:chatId/system-message', authenticateToken, async (req, res) => {
  try {
    const { chatId } = req.params;
    const { text } = req.body;
    
    const chat = await pool.query(
      'SELECT created_by FROM chats WHERE id = $1',
      [chatId]
    );
    
    if (chat.rows.length === 0) {
      return res.status(404).json({ error: 'Чат не найден' });
    }
    
    if (chat.rows[0].created_by !== req.user.id) {
      return res.status(403).json({ error: 'Только создатель чата может отправлять системные сообщения' });
    }
    
    const result = await pool.query(
      'INSERT INTO messages (chat_id, user_id, text, is_system) VALUES ($1, $2, $3, $4) RETURNING *',
      [chatId, req.user.id, text, true]
    );
    
    const message = result.rows[0];
    
    const io = req.app.get('io');
    io.to(`chat_${chatId}`).emit('new_system_message', {
      message: {
        ...message,
        username: req.user.username
      }
    });
    
    res.status(201).json({ message });
  } catch (error) {
    console.error('Ошибка отправки системного сообщения:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// Диагностический маршрут
app.get('/api/debug/db', async (req, res) => {
  try {
    const result = await pool.query('SELECT NOW() as current_time');
    const tables = await pool.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public'
    `);
    
    res.json({
      database: {
        connection: 'OK',
        current_time: result.rows[0].current_time,
        tables: tables.rows.map(t => t.table_name)
      }
    });
  } catch (err) {
    res.status(500).json({
      database: {
        connection: 'ERROR',
        error: err.message
      }
    });
  }
});

// 🔧 Запускаем HTTP сервер вместо app.listen
server.listen(PORT, () => {
  console.log('══════════════════════════════════════');
  console.log('🤖 КОРПОРАТИВНЫЙ МЕССЕНДЖЕР');
  console.log('🔐 Аутентификация включена');
  console.log('⚡ WebSocket Real-time включен');
  console.log('🔔 Система уведомлений активна');
  console.log('══════════════════════════════════════');
  console.log(`📍 Сервер запущен: http://localhost:${PORT}`);
  console.log(`🧪 Тестовая страница: http://localhost:${PORT}/test`);
  console.log('⏹️  Остановить: Ctrl + C');
  console.log('══════════════════════════════════════');
});