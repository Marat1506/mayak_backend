import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { WebhookEvent, WebhookEventStatus } from '../entities/webhook-event.entity';
import { Payment, PaymentStatus } from '../entities/payment.entity';
import { User } from '../entities/user.entity';
import { Subscription, SubscriptionStatus } from '../entities/subscription.entity';
import * as crypto from 'crypto';

interface WebhookPayload {
  eventId: string;
  signature: string;
  payload: {
    externalPaymentId: string;
    amount: number;
    currency: string;
    email?: string;
    externalUserId?: string;
    planId: string;
    status: string;
  };
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);
  private readonly webhookSecret = process.env.WEBHOOK_SECRET || 'secret';

  constructor(
    @InjectRepository(WebhookEvent)
    private webhookEventRepository: Repository<WebhookEvent>,
    @InjectRepository(Payment)
    private paymentRepository: Repository<Payment>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Subscription)
    private subscriptionRepository: Repository<Subscription>,
    private dataSource: DataSource,
  ) {}

  async processPaymentWebhook(data: WebhookPayload) {
    // 1. Валидация входных данных
    this.validateWebhookPayload(data);

    // 2. Проверка подписи
    this.validateSignature(data.payload, data.signature);

    // 3. Дедупликация - проверяем, не обрабатывали ли уже этот webhook
    const existingEvent = await this.webhookEventRepository.findOne({
      where: { externalEventId: data.eventId }
    });

    if (existingEvent) {
      this.logger.warn(`Duplicate webhook received: eventId=${data.eventId}`);
      
      if (existingEvent.status === WebhookEventStatus.PROCESSED) {
        return { eventId: data.eventId, duplicate: true };
      }
      
      // Если событие было в процессе обработки, но не завершилось - продолжаем
      if (existingEvent.status === WebhookEventStatus.PROCESSING) {
        existingEvent.status = WebhookEventStatus.RECEIVED;
        await this.webhookEventRepository.save(existingEvent);
      }
    }

    // 4. Создаем запись о webhook событии
    const webhookEvent = existingEvent || this.webhookEventRepository.create({
      externalEventId: data.eventId,
      eventType: 'payment',
      payload: data.payload,
      signatureHash: data.signature,
      status: WebhookEventStatus.RECEIVED,
    });

    await this.webhookEventRepository.save(webhookEvent);

    // 5. Обрабатываем в транзакции
    return await this.dataSource.transaction(async (manager) => {
      try {
        // Помечаем как обрабатываемое
        webhookEvent.status = WebhookEventStatus.PROCESSING;
        await manager.save(webhookEvent);

        // Проверяем дубль платежа
        const existingPayment = await manager.findOne(Payment, {
          where: { externalPaymentId: data.payload.externalPaymentId }
        });

        if (existingPayment) {
          this.logger.warn(`Payment already exists: ${data.payload.externalPaymentId}`);
          webhookEvent.status = WebhookEventStatus.DUPLICATE;
          await manager.save(webhookEvent);
          return { eventId: data.eventId, duplicate: true };
        }

        // Находим или создаем пользователя
        const user = await this.findOrCreateUser(manager, data.payload);

        // Создаем платеж
        const payment = manager.create(Payment, {
          externalPaymentId: data.payload.externalPaymentId,
          amount: data.payload.amount,
          currency: data.payload.currency,
          status: this.mapPaymentStatus(data.payload.status),
          processedAt: new Date(),
        });

        await manager.save(payment);

        // Если платеж успешный - активируем/продлеваем подписку
        if (payment.status === PaymentStatus.COMPLETED) {
          await this.activateOrExtendSubscription(manager, user, payment, data.payload.planId);
        }

        // Помечаем webhook как обработанный
        webhookEvent.status = WebhookEventStatus.PROCESSED;
        webhookEvent.processedAt = new Date();
        await manager.save(webhookEvent);

        this.logger.log(`Payment processed successfully: ${payment.externalPaymentId}`);
        
        return { eventId: data.eventId, paymentId: payment.id };

      } catch (error) {
        webhookEvent.status = WebhookEventStatus.FAILED;
        webhookEvent.errorMessage = error.message;
        webhookEvent.retryCount += 1;
        await manager.save(webhookEvent);
        throw error;
      }
    });
  }

  private validateWebhookPayload(data: WebhookPayload) {
    if (!data.eventId) {
      throw new HttpException('Missing eventId', HttpStatus.BAD_REQUEST);
    }
    
    if (!data.payload?.externalPaymentId) {
      throw new HttpException('Missing externalPaymentId', HttpStatus.BAD_REQUEST);
    }
    
    if (!data.payload?.amount || data.payload.amount <= 0) {
      throw new HttpException('Invalid amount', HttpStatus.BAD_REQUEST);
    }
  }

  private validateSignature(payload: any, signature: string) {
    const expectedSignature = crypto
      .createHmac('sha256', this.webhookSecret)
      .update(JSON.stringify(payload))
      .digest('hex');

    if (signature !== expectedSignature) {
      throw new HttpException('Invalid signature', HttpStatus.UNAUTHORIZED);
    }
  }

  private async findOrCreateUser(manager: any, payload: any): Promise<User> {
    let user: User;

    // Ищем по email
    if (payload.email) {
      user = await manager.findOne(User, { where: { email: payload.email } });
    }

    // Ищем по внешнему ID
    if (!user && payload.externalUserId) {
      user = await manager.findOne(User, { where: { externalId: payload.externalUserId } });
    }

    // Создаем нового пользователя
    if (!user) {
      if (!payload.email && !payload.externalUserId) {
        throw new HttpException('Cannot identify user', HttpStatus.BAD_REQUEST);
      }

      user = manager.create(User, {
        email: payload.email || `user_${payload.externalUserId}@temp.com`,
        externalId: payload.externalUserId,
      });

      await manager.save(user);
      this.logger.log(`Created new user: ${user.id}`);
    }

    return user;
  }

  private async activateOrExtendSubscription(
    manager: any,
    user: User,
    payment: Payment,
    planId: string
  ) {
    // Ищем активную подписку
    let subscription = await manager.findOne(Subscription, {
      where: {
        userId: user.id,
        planId: planId,
        status: SubscriptionStatus.ACTIVE
      }
    });

    const now = new Date();
    const oneMonth = 30 * 24 * 60 * 60 * 1000; // 30 дней

    if (subscription) {
      // Продлеваем существующую подписку
      subscription.expiresAt = new Date(subscription.expiresAt.getTime() + oneMonth);
      this.logger.log(`Extended subscription: ${subscription.id}`);
    } else {
      // Создаем новую подписку
      subscription = manager.create(Subscription, {
        userId: user.id,
        planId: planId,
        status: SubscriptionStatus.ACTIVE,
        startsAt: now,
        expiresAt: new Date(now.getTime() + oneMonth),
        autoRenew: true,
      });
      this.logger.log(`Created new subscription: ${subscription.id}`);
    }

    await manager.save(subscription);

    // Привязываем платеж к подписке
    payment.subscriptionId = subscription.id;
    await manager.save(payment);
  }

  private mapPaymentStatus(status: string): PaymentStatus {
    switch (status?.toLowerCase()) {
      case 'completed':
      case 'success':
        return PaymentStatus.COMPLETED;
      case 'failed':
      case 'error':
        return PaymentStatus.FAILED;
      case 'refunded':
        return PaymentStatus.REFUNDED;
      default:
        return PaymentStatus.PENDING;
    }
  }
}