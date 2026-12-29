"""Build-only: which kind of doctor (integration/specialties.yaml) each clinician
counts as at each place, for the families that ask (families.yaml
`asks_specialty`)."""
from integration.inputs.biller_places import practice_name
from integration.inputs.datasets import NPPES
from integration.table import Table

# The start of the NUCC codes of nurse practitioners, clinical nurse specialists and
# midwives: any other clinician with a kind is a doctor.
NURSES = ("363", "364", "367")
# A practice is about one kind of specialist when at least this share of its doctors are it.
FOCUS = 0.75
# A practice whose name says one of these is primary care, however it's registered.
PRIMARY_NAMES = "PRIMARY CARE|FAMILY (PRACTICE|MEDICINE)|INTERNAL MEDICINE"


class VisitClinicians(Table):
    """One row per place and clinician listed there for a service of a family that
    asks, on any network, with the kind their own NPPES specialty code counts as,
    empty when none, whether that kind's visit is primary care, and whether
    they're a doctor."""
    name = "visit_clinicians"
    key = ["place_id", "npi"]
    columns = {"place_id": "VARCHAR", "npi": "BIGINT", "specialty": "VARCHAR", "is_primary": "BOOLEAN",
               "doctor": "BOOLEAN"}

    def select(self, data_dir):
        return f"""
            SELECT d.place_id, d.npi, k.specialty, coalesce(s.benefit = 'primary_care', false) AS is_primary,
                   coalesce(left(n.taxonomy_code, 3) NOT IN {NURSES}, false) AS doctor
            FROM (SELECT DISTINCT place_id, unnest(providers) AS npi
                  FROM service_sites
                  JOIN service_list sl USING (service_id)
                  JOIN family_list f ON f.family = sl.family AND f.asks_specialty) d
            JOIN {NPPES.read(data_dir)} n ON n.npi = d.npi AND n.entity_type = 'individual'
            LEFT JOIN specialty_taxonomies k ON k.taxonomy_code = n.taxonomy_code
            LEFT JOIN specialties s ON s.specialty = k.specialty
        """


class VisitPractices(Table):
    """One row per place that isn't a hospital, with what the practice it belongs to
    says about the visits there. A practice is every place with its name
    (biller_places.practice_name), with all their clinicians (visit_clinicians) and
    the NPPES registrations of the organizations with that name:

    - `visits` is false where every registration, and every other organization's
      billing there, is one that isn't an office someone books a visit at
      (specialties.yaml `not_visits`), such as a physical therapy company's;
    - `focus` is the specialist kind at least FOCUS of its doctors with a kind are,
      as at a cardiology group with one doctor registered in internal medicine;
    - `says_primary` is true where its name says it's primary care (PRIMARY_NAMES), or
      a registration is primary care's and none is a specialist's;
    - `specialty_practice` is true where it has a focus, or has no primary care doctor
      and has a specialist or a specialist's registration. A practice that
      says it's primary care isn't one, so a community health center with a visiting
      cardiologist is still primary care."""
    name = "visit_practices"
    key = ["place_id"]
    columns = {"place_id": "VARCHAR", "visits": "BOOLEAN", "focus": "VARCHAR",
               "says_primary": "BOOLEAN", "specialty_practice": "BOOLEAN"}

    def select(self, data_dir):
        return f"""
            WITH named AS (
                SELECT DISTINCT place_id, {practice_name("name")} AS practice
                FROM biller_places WHERE kind != 'hospital'
            ),
            doctors AS (
                SELECT practice, specialty, is_primary, count(DISTINCT npi) AS doctors
                FROM named JOIN visit_clinicians USING (place_id)
                WHERE doctor AND specialty IS NOT NULL
                GROUP BY practice, specialty, is_primary
            ),
            staffed AS (
                SELECT practice, sum(doctors) FILTER (WHERE is_primary) AS primary_doctors,
                       sum(doctors) FILTER (WHERE NOT is_primary) AS specialists,
                       arg_max(specialty, (doctors, specialty)) FILTER (WHERE NOT is_primary) AS top,
                       max(doctors) FILTER (WHERE NOT is_primary) >= {FOCUS} * sum(doctors) AS focused
                FROM doctors
                GROUP BY practice
            ),
            registered AS (
                SELECT o.practice, bool_and(v.taxonomy_code IS NOT NULL) AS elsewhere,
                       coalesce(bool_or(s.benefit = 'primary_care'), false) AS primary_care,
                       coalesce(bool_or(s.benefit = 'specialist'), false) AS specialist
                FROM (SELECT DISTINCT {practice_name("org_name")} AS practice, taxonomy_code
                      FROM {NPPES.read(data_dir)}
                      WHERE entity_type = 'organization' AND taxonomy_code IS NOT NULL) o
                LEFT JOIN not_visits v USING (taxonomy_code)
                LEFT JOIN specialty_taxonomies k USING (taxonomy_code)
                LEFT JOIN specialties s ON s.specialty = k.specialty
                GROUP BY o.practice
            ),
            offices AS (
                SELECT DISTINCT b.place_id
                FROM biller_places b
                JOIN {NPPES.read(data_dir)} n ON n.npi = TRY_CAST(b.biller AS BIGINT) AND n.entity_type = 'organization'
                WHERE n.taxonomy_code IS NOT NULL AND n.taxonomy_code NOT IN (SELECT taxonomy_code FROM not_visits)
            )
            SELECT n.place_id,
                   n.says_primary OR NOT coalesce(r.elsewhere, false)
                       OR n.place_id IN (SELECT place_id FROM offices) AS visits,
                   CASE WHEN d.focused THEN d.top END AS focus,
                   n.says_primary,
                   NOT n.says_primary
                       AND (coalesce(d.focused, false)
                            OR (coalesce(d.primary_doctors, 0) = 0
                                AND (coalesce(d.specialists, 0) > 0 OR coalesce(r.specialist, false))))
                       AS specialty_practice
            FROM (SELECT named.*, regexp_matches(practice, '\\b({PRIMARY_NAMES})\\b')
                                  OR coalesce(primary_care AND NOT specialist, false) AS says_primary
                  FROM named LEFT JOIN registered USING (practice)) n
            LEFT JOIN staffed d USING (practice)
            LEFT JOIN registered r USING (practice)
        """


class VisitKinds(Table):
    """One row per place and clinician there who counts as a kind of doctor. It's
    the kind their own specialty code counts as, except for primary care's, which a
    code can name wherever its holder works (a family nurse practitioner's is what
    they trained in):

    - nobody counts as primary care at a specialty practice (visit_practices);
    - a nurse practitioner counts as primary care beside other doctors only where one
      of them is a primary care doctor, unless the practice says it's primary care, so a large system's kidney clinic isn't primary care.

    Nobody counts as any kind at a place that isn't an office for visits."""
    name = "visit_kinds"
    key = ["place_id", "npi"]
    columns = {"place_id": "VARCHAR", "npi": "BIGINT", "specialty": "VARCHAR"}

    def select(self, data_dir):
        return """
            SELECT c.place_id, c.npi, c.specialty
            FROM (SELECT *, coalesce(bool_or(is_primary) FILTER (WHERE doctor AND specialty IS NOT NULL)
                                OVER (PARTITION BY place_id), true) AS primary_place
                  FROM visit_clinicians) c
            JOIN visit_practices p USING (place_id)
            WHERE c.specialty IS NOT NULL AND p.visits
              AND (NOT c.is_primary OR (NOT p.specialty_practice
                                     AND (c.doctor OR c.primary_place OR p.says_primary)))
        """
