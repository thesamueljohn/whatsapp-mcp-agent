-- How the attachment is delivered when it differs from message_type: audio, video or voice_note.
ALTER TABLE drafts ADD COLUMN send_kind TEXT;
