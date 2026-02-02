# Решение: Надежный webhook платежа и подписка

## Часть 3. Edge Cases

### 1. Webhook пришел дважды
**Решение**: Дедупликация по `external_event_id`
- Проверяем существование записи в `webhook_events`
- Если статус `PROCESSED` - возвращаем 200 с флагом `duplicate: true`
- Если статус `PROCESSING` - сбрасываем на `RECEIVED` и продолжаем обработку

### 2. Webhook пришел раньше создания user
**Решение**: Создаем пользователя на лету
- Если есть `email` - создаем пользователя с этим email
- Если есть только `externalUserId` - создаем с временным email
- Если нет ни того, ни другого - возвращаем 400 Bad Request

### 3. Webhook пришел без email, но есть externalPaymentId
**Решение**: Ищем по `externalUserId` или создаем временного пользователя
- Проверяем наличие `externalUserId` в payload
- Ищем пользователя по `external_id`
- Создаем с временным email если не найден

### 4. Webhook пришел с другой суммой, чем план
**Решение**: Логируем расхождение, но обрабатываем платеж
- Записываем фактическую сумму в `payments.amount`
- Логируем предупреждение о расхождении
- Активируем подписку (бизнес-логика может отличаться)

### 5. Webhook пришел через неделю
**Решение**: Обрабатываем как обычно
- Проверяем дедупликацию по `external_payment_id`
- Если платеж новый - создаем и активируем подписку
- Время задержки логируется для мониторинга

### 6. Сервер упал после записи payment, но до subscription
**Решение**: Идемпотентность через статусы
- При повторном webhook проверяем существование платежа
- Если платеж есть, но подписка не активирована - доактивируем
- Транзакция гарантирует атомарность операций

## Часть 4. Debuggability и наблюдаемость

### Обязательные поля для логирования:
```typescript
// Каждый webhook запрос
{
  eventId: string,
  externalPaymentId: string,
  userId: string,
  amount: number,
  currency: string,
  status: string,
  processingTime: number,
  timestamp: Date,
  userAgent: string,
  ipAddress: string
}

// Ошибки
{
  eventId: string,
  errorType: string,
  errorMessage: string,
  stackTrace: string,
  payload: object,
  retryCount: number
}

// Бизнес-события
{
  eventType: 'subscription_created' | 'subscription_extended' | 'payment_processed',
  userId: string,
  subscriptionId: string,
  paymentId: string,
  metadata: object
}
```

### Метрики для мониторинга:
1. **webhook_requests_total** (counter) - общее количество webhook'ов
2. **webhook_processing_duration** (histogram) - время обработки
3. **webhook_errors_total** (counter) - количество ошибок по типам
4. **duplicate_webhooks_total** (counter) - количество дублей
5. **active_subscriptions** (gauge) - количество активных подписок
6. **failed_payments_total** (counter) - неуспешные платежи

### Алерты:
1. **Критические**:
   - Webhook error rate > 5% за 5 минут
   - Processing time > 10 секунд
   - Database connection failures

2. **Предупреждения**:
   - Duplicate webhook rate > 20% за час
   - Delayed webhooks (> 1 час от создания)
   - Subscription activation failures

3. **Информационные**:
   - Необычные суммы платежей
   - Новые типы ошибок
   - Пиковая нагрузка

### Дашборды:
- Реальное время: webhook throughput, error rate, response times
- Бизнес-метрики: новые подписки, продления, revenue
- Техническая диагностика: database performance, queue depth

## Top 3 риска:

1. **Race conditions при дублях** - решается через уникальные индексы и транзакции
2. **Потеря данных при сбоях** - решается через идемпотентность и retry логику
3. **Неконсистентность данных** - решается через транзакции и статусы

## MVP приоритеты (что резать первым):

1. Убрать retry механизм для webhook'ов
2. Упростить валидацию подписи
3. Убрать детальное логирование и метрики
4. Убрать поддержку множественных планов

## Реакция на ночной инцидент:

1. **Проверить алерты** - определить масштаб проблемы
2. **Посмотреть логи** - найти паттерн ошибок
3. **Проверить БД** - консистентность данных
4. **Временное решение** - отключить проблемные webhook'и если нужно
5. **Мониторинг восстановления** - следить за метриками после фикса