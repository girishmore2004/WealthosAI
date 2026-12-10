import { Module } from "@nestjs/common";
import { InsuranceModule } from "../insurance/insurance.module";
import { InvestmentsModule } from "../investments/investments.module";
import { RecurrenceModule } from "../common/recurrence/recurrence.module";
import { FinancialCoreModule } from "../financial-core/financial-core.module";
import { ReceivablesModule } from "../receivables/receivables.module";
import { ScheduleRunnerService } from "./schedule-runner.service";
import { ScheduleJobsService } from "./schedule-jobs.service";
import { SchedulesController } from "./schedules.controller";

// Auto / Ask-me schedules across sections (premiums, SIPs, recurring income & expenses, goal plans,
// receivable reminders). Additive: it only calls the owning modules' existing methods.
@Module({
  imports: [InsuranceModule, InvestmentsModule, RecurrenceModule, FinancialCoreModule, ReceivablesModule],
  controllers: [SchedulesController],
  providers: [ScheduleRunnerService, ScheduleJobsService],
  exports: [ScheduleRunnerService],
})
export class SchedulesModule {}
