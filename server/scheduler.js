'use strict';

const {
  shanghaiClock,
  isTradingSession
} = require('./trading-calendar');

function createScheduler(service, {
  log = console.log,
  now = () => new Date(),
  intervalMs = 5000
} = {}) {
  let stopped = false;
  let running = false;
  let postCloseRunning = false;
  let shareRunning = false;
  let lastQuoteTick = 0;
  let lastRetryCheck = 0;

  async function runCheck() {
    if (stopped || running) return;
    running = true;
    const currentTime = now();
    let calendar;
    try {
      if (service.ensureTradingCalendar) {
        await service.ensureTradingCalendar({ date: currentTime });
      }
      calendar = service.getTradingCalendarStatus
        ? service.getTradingCalendarStatus(currentTime)
        : null;
      const shouldQuote = isTradingSession(currentTime, calendar) &&
        currentTime.getTime() - lastQuoteTick >= 30000;
      if (shouldQuote) {
        lastQuoteTick = currentTime.getTime();
        await service.refreshQuotes();
      }
    } catch (error) {
      log(`[scheduler] 更新失败: ${error.message}`);
    } finally {
      running = false;
    }
    if (stopped) return;
    const tasks = [];
    if (service.runPostCloseTasks && !postCloseRunning) {
      tasks.push(runPostClose(currentTime, calendar));
    }
    if (
      service.retryPendingOfficialShares && !service.initializing && !shareRunning &&
      currentTime.getTime() - lastRetryCheck >= 30000
    ) {
      lastRetryCheck = currentTime.getTime();
      tasks.push(runShares());
    }
    await Promise.all(tasks);
  }

  async function runPostClose(currentTime, calendar) {
    postCloseRunning = true;
    try {
      await service.runPostCloseTasks(currentTime, calendar);
    } catch (error) {
      log(`[scheduler] 收盘任务失败: ${error.message}`);
    } finally {
      postCloseRunning = false;
    }
  }

  async function runShares() {
    shareRunning = true;
    try {
      const result = await service.retryPendingOfficialShares();
      if (result) log('[scheduler] 已执行官方份额批次');
    } catch (error) {
      log(`[scheduler] 官方份额任务失败: ${error.message}`);
    } finally {
      shareRunning = false;
    }
  }

  const timer = setInterval(runCheck, intervalMs);
  timer.unref();
  return {
    runCheck,
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}

module.exports = { shanghaiClock, isTradingSession, createScheduler };

