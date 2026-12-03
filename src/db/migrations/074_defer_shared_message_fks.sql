-- Deleting an agent removes its shared conversations, and with them its
-- messages, batches and files. Postgres checked these four immediate
-- NO ACTION keys before that nested cascade had finished, so any agent that
-- had replied in its shared chat could not be deleted ("still referenced from
-- table shared_messages"). Deferred NO ACTION runs the check at commit, after
-- the cascade, and still rejects a delete that would leave a message behind.
-- Same pattern as 049 for guest senders. ALTER CONSTRAINT keeps the key and
-- skips revalidation, and running it again is harmless.
ALTER TABLE shared_messages ALTER CONSTRAINT shared_messages_sender_agent_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE shared_messages ALTER CONSTRAINT shared_messages_batch_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE shared_messages ALTER CONSTRAINT shared_messages_question_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE shared_files ALTER CONSTRAINT shared_files_message_id_fkey DEFERRABLE INITIALLY DEFERRED;
