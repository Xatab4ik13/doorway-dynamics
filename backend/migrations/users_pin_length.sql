-- Пароль сотрудника стал длиной 8 цифр вместо ПИН-кода из 4
ALTER TABLE users ALTER COLUMN pin TYPE varchar(32);
