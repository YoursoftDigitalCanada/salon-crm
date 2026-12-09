import { type DynamicModule, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { JwtModule } from "@nestjs/jwt";
import {
  HEALTH_OPTIONS,
  HealthController,
  postgresCheck,
  redisCheck,
  type HealthCheck,
} from "@salon/server-kit";
import { AuditService } from "./common/audit.service";
import { IdempotencyService } from "./common/idempotency.service";
import { AuthGuard } from "./common/auth.guard";
import { BruteForceService } from "./common/brute-force.service";
import { MembershipCache } from "./common/membership-cache";
import { RealtimeService } from "./common/realtime.service";
import { RevokedSessions } from "./common/sessions";
import type { Env } from "./env";
import { InfraModule } from "./infra/infra.module";
import { CaptchaService } from "./common/captcha.service";
import { RateLimitGuard } from "./common/rate-limit.guard";
import { AuthController } from "./modules/auth/auth.controller";
import { AuthService } from "./modules/auth/auth.service";
import { GoogleAuthService } from "./modules/auth/google.service";
import { TokensService } from "./modules/auth/tokens.service";
import { MailModule } from "./modules/mail/mail.service";
import { SmsModule } from "./modules/sms/sms.service";
import { AppointmentsController } from "./modules/appointments/appointments.controller";
import { AppointmentsService } from "./modules/appointments/appointments.service";
import { AvailabilityService } from "./modules/appointments/availability.service";
import { ClassesController } from "./modules/appointments/classes.controller";
import { ClassesService } from "./modules/appointments/classes.service";
import { WaitlistController } from "./modules/appointments/waitlist.controller";
import { WalkInsController } from "./modules/appointments/walk-ins.controller";
import { CalendarFeedController } from "./modules/appointments/calendar-feed.controller";
import { CalendarFeedService } from "./modules/appointments/calendar-feed.service";
import { GcalController } from "./modules/appointments/gcal.controller";
import { PublicController } from "./modules/public/public.controller";
import { PublicService } from "./modules/public/public.service";
import { ReviewsController } from "./modules/reviews/reviews.controller";
import { ReviewsService } from "./modules/reviews/reviews.service";
import { VerificationService } from "./modules/public/verification.service";
import { GcalSyncService } from "./modules/appointments/gcal-sync.service";
import { WalkInsService } from "./modules/appointments/walk-ins.service";
import { WaitlistOffersService } from "./modules/appointments/waitlist-offers.service";
import { WaitlistService } from "./modules/appointments/waitlist.service";
import { MeController } from "./modules/me/me.controller";
import { OnboardingController } from "./modules/onboarding/onboarding.controller";
import { CatalogController } from "./modules/catalog/catalog.controller";
import { CatalogService } from "./modules/catalog/catalog.service";
import { ClientFilesController } from "./modules/clients/client-files.controller";
import { ClientFilesService } from "./modules/clients/client-files.service";
import { ClientsController } from "./modules/clients/clients.controller";
import { ClientsService } from "./modules/clients/clients.service";
import { ClientMergeService } from "./modules/clients/merge.service";
import { HouseholdController } from "./modules/clients/household.controller";
import { HouseholdService } from "./modules/clients/household.service";
import { ClientImportController } from "./modules/clients/import.controller";
import { ClientImportService } from "./modules/clients/import.service";
import { ClientExportController } from "./modules/clients/export.controller";
import { ClientExportService } from "./modules/clients/export.service";
import { ConsentController } from "./modules/clients/consent.controller";
import { ConsentService } from "./modules/clients/consent.service";
import { ClientTimelineService } from "./modules/clients/timeline.service";
import { StaffController } from "./modules/staff/staff.controller";
import { StaffService } from "./modules/staff/staff.service";
import { BusinessController } from "./modules/business/business.controller";
import { BusinessService } from "./modules/business/business.service";
import { StorageModule } from "./modules/storage/storage.module";
import { KnowledgeModule } from "./modules/knowledge/knowledge.module";
import { CallsModule } from "./modules/calls/calls.module";
import { PhoneNumbersModule } from "./modules/phone-numbers/phone-numbers.module";
import { InsightsModule } from "./modules/insights/insights.module";
import {
  DevPayController,
  PaymentsController,
  PaymentWebhooksController,
} from "./modules/payments/payments.controller";
import {
  DevDnsController,
  DomainController,
  TlsAskController,
} from "./modules/domains/domains.controller";
import { DomainsService } from "./modules/domains/domains.service";
import { PaymentsService } from "./modules/payments/payments.service";
import { PublicReceiptController, SalesController } from "./modules/sales/sales.controller";
import { ReceiptPdf, ReceiptService } from "./modules/sales/receipt.service";
import { CommissionsController } from "./modules/sales/commissions.controller";
import { CommissionsService } from "./modules/sales/commissions.service";
import { CouponsController } from "./modules/sales/coupons.controller";
import { CouponsService } from "./modules/sales/coupons.service";
import { LoyaltyController } from "./modules/sales/loyalty.controller";
import { LoyaltyService } from "./modules/sales/loyalty.service";
import { WalletController } from "./modules/sales/wallet.controller";
import { WalletService } from "./modules/sales/wallet.service";
import { GiftCardsController } from "./modules/sales/gift-cards.controller";
import { GiftCardsService } from "./modules/sales/gift-cards.service";
import { MembershipsController } from "./modules/sales/memberships.controller";
import { MembershipsService } from "./modules/sales/memberships.service";
import { PackagesController } from "./modules/sales/packages.controller";
import { PackagesService } from "./modules/sales/packages.service";
import { ProductsController } from "./modules/sales/products.controller";
import { RegisterController } from "./modules/sales/register.controller";
import { RegisterService } from "./modules/sales/register.service";
import { SalesService } from "./modules/sales/sales.service";
import { InventoryController } from "./modules/inventory/inventory.controller";
import { InventoryService } from "./modules/inventory/inventory.service";
import { PurchasingController } from "./modules/inventory/purchasing.controller";
import { PurchasingService } from "./modules/inventory/purchasing.service";
import { StocktakeController } from "./modules/inventory/stocktake.controller";
import { StocktakeService } from "./modules/inventory/stocktake.service";
import { LowStockService } from "./modules/inventory/low-stock.service";
import { InventoryIoController } from "./modules/inventory/inventory-io.controller";
import { ChannelHooksController, ChannelsController, DevChannelsController } from "./modules/channels/channels.controller";
import { TeamTelegramController, TeamTelegramService } from "./modules/messaging/team-telegram.service";
import { ChannelsService } from "./modules/channels/channels.service";
import { EmailSenderService } from "./modules/channels/email-sender.service";
import { DevAiController, DevTeamBotController, DevWhatsAppController, TeamWhatsAppController, WaAiController, WaCatalogController, WaFlowHookController, WaFlowsController, WaTemplatesController, WhatsAppController, WhatsAppHooksController } from "./modules/whatsapp/whatsapp.controller";
import { WaFlowService } from "./modules/whatsapp/wa-flow.service";
import { SalonPorts } from "./modules/ai/salon-port";
import { VoiceToolsController } from "./modules/ai/voice-tools.controller";
import { AgentsController } from "./modules/agents/agents.controller";
import { VoiceToolsService } from "./modules/ai/voice-tools.service";
import { WaAiService } from "./modules/ai/wa-ai.service";
import { PayLinksService } from "./modules/payments/pay-links.service";
import { EbillService } from "./modules/whatsapp/ebill.service";
import { WaInboundService } from "./modules/whatsapp/wa-inbound.service";
import { TeamBotService } from "./modules/whatsapp/team-bot.service";
import { WaCostsService } from "./modules/whatsapp/wa-costs.service";
import { WaCatalogService } from "./modules/whatsapp/wa-catalog.service";
import { WaCoexistService } from "./modules/whatsapp/wa-coexist.service";
import { WaTemplatesService } from "./modules/whatsapp/wa-templates.service";
import { WhatsAppService } from "./modules/whatsapp/whatsapp.service";
import { WaTwilioService } from "./modules/whatsapp/wa-twilio.service";
import { WaTwilioController, WaTwilioHooksController } from "./modules/whatsapp/wa-twilio.controller";
import { CampaignsController, CampaignTrackingController, DevWorkflowsController, InboxController, MessagingController, TemplatesController, WorkflowsController } from "./modules/messaging/messaging.controller";
import { CampaignsService } from "./modules/messaging/campaigns.service";
import { InboxService } from "./modules/messaging/inbox.service";
import { WorkflowsService } from "./modules/messaging/workflows.service";
import { TemplatesService } from "./modules/messaging/templates.service";
import { EventsService } from "./modules/messaging/events.service";
import { NotifyService } from "./modules/messaging/notify.service";
import { MessagingRulesService } from "./modules/messaging/rules.service";
import { MessagingRulesController } from "./modules/messaging/rules.controller";
import { MarketingConsentService } from "./modules/messaging/marketing-consent.service";
import { MarketingConsentController, UnsubscribeController } from "./modules/messaging/marketing-consent.controller";
import { InventoryIoService } from "./modules/inventory/inventory-io.service";
import { NotificationsController } from "./modules/me/notifications.controller";
import { NotifyUserService } from "./modules/notify-user/notify-user.service";
import { PushController } from "./modules/notify-user/push.controller";
import { PushService } from "./modules/notify-user/push.service";
import { ChatController } from "./modules/chat/chat.controller";
import { ChatService } from "./modules/chat/chat.service";
import { SetupController } from "./modules/setup/setup.controller";
import { SetupService } from "./modules/setup/setup.service";
import { OnboardingService } from "./modules/onboarding/onboarding.service";
import { TeamController } from "./modules/team/team.controller";
import { TeamService } from "./modules/team/team.service";
import { TenantSetupService } from "./modules/tenants/tenant-setup.service";
import { LeadsController, LeadStagesController } from "./modules/leads/leads.controller";
import { LeadsService } from "./modules/leads/leads.service";
import { DevMetaLeadsController, MetaLeadsController, MetaLeadsHooksController } from "./modules/leads/meta-leads.controller";
import { MetaLeadsService } from "./modules/leads/meta-leads.service";
import { RealtimeRelayService } from "./modules/leads/realtime-relay";
import { USER_NOTIFIER } from "./modules/leads/notifier";
import { TasksController } from "./modules/tasks/tasks.controller";
import { TasksService } from "./modules/tasks/tasks.service";
import { ActivityController } from "./modules/activity/activity.controller";
import { ActivityService } from "./modules/activity/activity.service";
import { SearchController } from "./modules/search/search.controller";
import { SearchService } from "./modules/search/search.service";
import { ReportsController } from "./modules/reports/reports.controller";
import { ReportsService } from "./modules/reports/reports.service";
import { ReportLinksService } from "./modules/reports/links.service";
import { ADMIN_CONTROLLERS, ADMIN_PROVIDERS } from "./modules/admin/admin.module";
import { BILLING_CONTROLLERS, BILLING_PROVIDERS } from "./modules/billing/billing.module";
import { TenantDataController } from "./modules/tenants/tenant-data.controller";
import { TenantDataService } from "./modules/tenants/tenant-data.service";

export const SERVICE_NAME = "api";
export const VERSION = process.env.npm_package_version ?? "0.1.0";

@Module({})
export class AppModule {
  /** `checks` can be overridden in tests to simulate a dependency outage. */
  static forRoot(env: Env, checks?: Record<string, HealthCheck>): DynamicModule {
    return {
      module: AppModule,
      imports: [
        InfraModule.forRoot(env),
        JwtModule.register({}),
        MailModule,
        SmsModule,
        StorageModule,
        KnowledgeModule,
        CallsModule,
        PhoneNumbersModule,
        // Phase 15 (Dev B): GET /reports/dashboard, /reports/calls, /reports/whatsapp.
        InsightsModule,
      ],
      controllers: [
        HealthController,
        AuthController,
        MeController,
        TeamController,
        OnboardingController,
        SetupController,
        CatalogController,
        StaffController,
        BusinessController,
        ClientsController,
        HouseholdController,
        ClientFilesController,
        ClientImportController,
        ClientExportController,
        ConsentController,
        AppointmentsController,
        ClassesController,
        WaitlistController,
        WalkInsController,
        CalendarFeedController,
        GcalController,
        PublicController,
        ReviewsController,
        PaymentsController,
        PaymentWebhooksController,
        DevPayController,
        DomainController,
        SalesController,
        PublicReceiptController,
        InventoryController,
        InventoryIoController,
        ChannelsController,
        ChannelHooksController,
        DevChannelsController,
        TeamWhatsAppController,
        TeamTelegramController,
        DevTeamBotController,
        WhatsAppController,
        WaCatalogController,
        WaTemplatesController,
        WhatsAppHooksController,
        WaTwilioController,
        WaTwilioHooksController,
        WaFlowsController,
        WaAiController,
        DevAiController,
        WaFlowHookController,
        DevWhatsAppController,
        MessagingController,
        MessagingRulesController,
        TemplatesController,
        WorkflowsController,
        DevWorkflowsController,
        CampaignsController,
        CampaignTrackingController,
        InboxController,
        UnsubscribeController,
        MarketingConsentController,
        PurchasingController,
        StocktakeController,
        NotificationsController,
        PushController,
        ChatController,
        RegisterController,
        ProductsController,
        CouponsController,
        CommissionsController,
        LoyaltyController,
        WalletController,
        PackagesController,
        MembershipsController,
        GiftCardsController,
        TlsAskController,
        VoiceToolsController,
        AgentsController,
        DevDnsController,
        // Phase 14 (Dev A): leads, Lead Ads, tasks, activity, search.
        LeadsController,
        LeadStagesController,
        MetaLeadsController,
        MetaLeadsHooksController,
        DevMetaLeadsController,
        TasksController,
        ActivityController,
        SearchController,
        // Phase 15 (Dev A): reports.
        ReportsController,
        // Phase 16 (Dev B): the super-admin panel (/admin/*), announcements and the impersonation banner.
        ...ADMIN_CONTROLLERS,
        // Phase 16 (Dev A): SaaS billing (/billing/*, /webhooks/stripe, /webhooks/razorpay, /dev/billing).
        ...BILLING_CONTROLLERS,
        // Phase 17 (Dev B): the owner's full data export and salon deletion.
        TenantDataController,
      ],
      providers: [
        {
          provide: HEALTH_OPTIONS,
          useValue: {
            service: SERVICE_NAME,
            version: VERSION,
            checks: checks ?? {
              postgres: postgresCheck(env.DATABASE_URL),
              redis: redisCheck(env.REDIS_URL),
            },
          },
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        // Phase 17: per-route limits for webhooks, public page reads, reports, exports and imports (after AuthGuard).
        { provide: APP_GUARD, useClass: RateLimitGuard },
        AuditService,
        BruteForceService,
        CaptchaService,
        MembershipCache,
        RevokedSessions,
        TokensService,
        AuthService,
        GoogleAuthService,
        TenantSetupService,
        TeamService,
        OnboardingService,
        SetupService,
        CatalogService,
        StaffService,
        ClientsService,
        HouseholdService,
        ClientFilesService,
        ClientMergeService,
        ClientImportService,
        ClientExportService,
        ConsentService,
        ClientTimelineService,
        BusinessService,
        RealtimeService,
        IdempotencyService,
        AvailabilityService,
        AppointmentsService,
        ClassesService,
        WaitlistOffersService,
        WaitlistService,
        WalkInsService,
        CalendarFeedService,
        GcalSyncService,
        PublicService,
        VerificationService,
        ReviewsService,
        PaymentsService,
        DomainsService,
        SalesService,
        CouponsService,
        CommissionsService,
        LoyaltyService,
        WalletService,
        PackagesService,
        MembershipsService,
        GiftCardsService,
        RegisterService,
        ReceiptPdf,
        ReceiptService,
        InventoryService,
        PurchasingService,
        StocktakeService,
        LowStockService,
        InventoryIoService,
        ChannelsService,
        EmailSenderService,
        WhatsAppService,
        WaTwilioService,
        WaTemplatesService,
        WaInboundService,
        TeamBotService,
        TeamTelegramService,
        WaCostsService,
        WaCatalogService,
        WaCoexistService,
        WaFlowService,
        WaAiService,
        SalonPorts,
        VoiceToolsService,
        PayLinksService,
        EbillService,
        NotifyService,
        MessagingRulesService,
        NotifyUserService,
        PushService,
        ChatService,
        TemplatesService,
        EventsService,
        MarketingConsentService,
        WorkflowsService,
        CampaignsService,
        InboxService,
        // Phase 14 (Dev A). Leads and tasks notify through Dev B's NotifyUserService (USER_NOTIFIER).
        LeadsService,
        MetaLeadsService,
        TasksService,
        ActivityService,
        SearchService,
        RealtimeRelayService,
        { provide: USER_NOTIFIER, useExisting: NotifyUserService },
        // Phase 15 (Dev A): reports.
        ReportsService,
        ReportLinksService,
        // Phase 16 (Dev B): the super-admin panel (platform connection, impersonation, metrics, announcements).
        ...ADMIN_PROVIDERS,
        // Phase 16 (Dev A): SaaS billing.
        ...BILLING_PROVIDERS,
        // Phase 17 (Dev B): the owner's full data export and salon deletion.
        TenantDataService,
      ],
    };
  }
}
