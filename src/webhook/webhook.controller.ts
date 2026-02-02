import { Controller, Post, Body, Headers, HttpStatus, HttpException, Logger } from '@nestjs/common';
import { WebhookService } from './webhook.service';

@Controller('webhook')
export class WebhookController {
  private readonly logger = new Logger(WebhookController.name);

  constructor(private readonly webhookService: WebhookService) {}

  @Post('payment')
  async handlePaymentWebhook(
    @Body() payload: any,
    @Headers('x-signature') signature: string,
    @Headers('x-event-id') eventId: string,
  ) {
    const startTime = Date.now();
    
    try {
      this.logger.log(`Webhook received: eventId=${eventId}, type=payment`);
      
      const result = await this.webhookService.processPaymentWebhook({
        eventId,
        signature,
        payload,
      });

      this.logger.log(`Webhook processed successfully: eventId=${eventId}, duration=${Date.now() - startTime}ms`);
      
      return {
        status: 'success',
        eventId: result.eventId,
        processed: true
      };
      
    } catch (error) {
      this.logger.error(`Webhook processing failed: eventId=${eventId}, error=${error.message}`, error.stack);
      
      if (error instanceof HttpException) {
        throw error;
      }
      
      // 5xx для системных ошибок - платежная система будет ретраить
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }
}