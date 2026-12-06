ALTER TABLE tarefas ADD COLUMN tipo TEXT CHECK (tipo IN ('lista', 'kanban'));

UPDATE tarefas SET tipo = 'kanban' WHERE origem = 'KANBAN' AND tipo IS NULL;
