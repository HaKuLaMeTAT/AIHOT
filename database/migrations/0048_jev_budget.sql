-- Shadow comparisons use a separate paid-service budget. No existing model or thresholds change.
INSERT INTO budgets (service, per_minute, per_hour, per_day, note)
VALUES ('jev', 3, 30, 100, 'Jev 旁路初始调用上限；另受全局及项目预算限制，非金额上限')
ON CONFLICT (service) DO NOTHING;
