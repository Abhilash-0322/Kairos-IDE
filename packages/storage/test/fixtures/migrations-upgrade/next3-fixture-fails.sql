-- Test fixture for M5-C7: a migration that fails partway and must roll back whole.
CREATE TABLE fixture_partial (x INTEGER NOT NULL);
INSERT INTO fixture_partial VALUES (1);
INSERT INTO fixture_partial VALUES (NULL);
