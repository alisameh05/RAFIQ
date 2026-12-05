"""Private D21 contact configuration. Versions identify only current destinations."""

import re
from typing import Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator, model_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

MESSAGE_TEMPLATE = (
    "RAFIQ observed sustained signs of drowsiness for [driver name] at [time]. "
    "Please call [driver name] to check on them."
)
EMAIL_ATOM = r"[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+"
DOMAIN_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
EMAIL = re.compile(rf"{EMAIL_ATOM}(?:\.{EMAIL_ATOM})*@{DOMAIN_LABEL}(?:\.{DOMAIN_LABEL})+")


class ContactInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    email: str | None = Field(max_length=254)
    whatsappNumber: str | None = Field(pattern=r"^\+[1-9][0-9]{1,14}$")

    @field_validator("name")
    @classmethod
    def valid_name(cls, value: str) -> str:
        if re.search(r"[\x00-\x1f\x7f\ud800-\udfff]", value):
            raise ValueError("Invalid contact name")
        return value

    @field_validator("email")
    @classmethod
    def valid_email(cls, value: str | None) -> str | None:
        if value is not None:
            mailbox, _, domain = value.partition("@")
            if len(mailbox) > 64 or not EMAIL.fullmatch(value):
                raise ValueError("Invalid email address")
            return mailbox + "@" + domain.lower()
        return value

    @model_validator(mode="after")
    def requires_destination(self):
        if self.email is None and self.whatsappNumber is None:
            raise ValueError("Add an email address or a WhatsApp number")
        return self


class OrderContacts(BaseModel):
    model_config = ConfigDict(extra="forbid")
    contactIds: list[UUID] = Field(max_length=2)


class LocationConsent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sharePreciseLocation: StrictBool


Channel = Literal["email", "whatsapp"]
ChannelStatus = Literal["eligible", "notQualified", "optInRequired", "optedOut", "unavailable"]


class ChannelEligibility(BaseModel):
    channel: Channel
    status: ChannelStatus


class Contact(BaseModel):
    contactId: UUID
    name: str
    email: str | None
    whatsappNumber: str | None
    destinationVersion: UUID
    channels: list[ChannelEligibility]


class EmergencySettings(LocationConsent):
    contacts: list[Contact]
    availableChannels: list[ChannelEligibility]
    messageTemplate: str = MESSAGE_TEMPLATE


class ContactUnavailable(Exception):
    pass


class ContactCapacity(Exception):
    pass


class StaleContactOrder(Exception):
    pass


def qualification(connection: Connection):
    statuses = dict(connection.execute(text("""
        SELECT channel, status FROM rafiq_fixture.emergency_channel_qualification
    """)).all())
    return {channel: statuses.get(channel, "unavailable") for channel in ("email", "whatsapp")}


def active_contacts(connection: Connection, owner: UUID):
    return connection.execute(text("""
        SELECT c.*, p.opted_in FROM rafiq_fixture.emergency_contacts c
        LEFT JOIN rafiq_fixture.emergency_whatsapp_permissions p
            ON p.driver_id = c.driver_id AND p.whatsapp_number = c.whatsapp_number
        WHERE c.driver_id = :owner AND c.position IS NOT NULL
        ORDER BY c.position
    """), {"owner": owner}).mappings().all()


def contact_response(row, statuses) -> Contact:
    channels = []
    if row["email"] is not None:
        channels.append(ChannelEligibility(channel="email", status=statuses["email"]))
    if row["whatsapp_number"] is not None:
        status = statuses["whatsapp"]
        if status != "unavailable" and row["opted_in"] is False:
            status = "optedOut"
        elif status == "eligible" and row["opted_in"] is not True:
            status = "optInRequired"
        channels.append(ChannelEligibility(channel="whatsapp", status=status))
    return Contact(
        contactId=row["id"], name=row["name"], email=row["email"], whatsappNumber=row["whatsapp_number"],
        destinationVersion=row["destination_version"], channels=channels,
    )


def location_sharing_allowed(connection: Connection, owner: UUID) -> bool:
    return connection.execute(text("""
        SELECT share_precise_location FROM rafiq_fixture.driver_accounts WHERE id = :owner
    """), {"owner": owner}).scalar_one()


def emergency_settings(connection: Connection, owner: UUID) -> EmergencySettings:
    statuses = qualification(connection)
    return EmergencySettings(
        contacts=[contact_response(row, statuses) for row in active_contacts(connection, owner)],
        availableChannels=[ChannelEligibility(channel=channel, status=status) for channel, status in statuses.items()],
        sharePreciseLocation=location_sharing_allowed(connection, owner),
    )


def save_contact(connection: Connection, owner: UUID, contact_id: UUID, draft: ContactInput):
    contacts = active_contacts(connection, owner)
    current = next((row for row in contacts if row["id"] == contact_id), None)
    values = {"id": contact_id, "owner": owner, "version": uuid4(), **draft.model_dump()}
    if current is None:
        if len(contacts) == 2:
            raise ContactCapacity
        inserted = connection.execute(text("""
            INSERT INTO rafiq_fixture.emergency_contacts
                (id, driver_id, position, name, email, whatsapp_number, destination_version)
            VALUES (:id, :owner, :position, :name, :email, :whatsappNumber, :version)
            ON CONFLICT (id) DO NOTHING
            RETURNING id
        """), {**values, "position": len(contacts) + 1}).scalar_one_or_none()
        if inserted is None:
            raise ContactUnavailable
    elif (draft.name, draft.email, draft.whatsappNumber) != (
        current["name"], current["email"], current["whatsapp_number"],
    ):
        connection.execute(text("""
            UPDATE rafiq_fixture.emergency_contacts
            SET name = :name, email = :email, whatsapp_number = :whatsappNumber,
                destination_version = :version
            WHERE driver_id = :owner AND id = :id AND position IS NOT NULL
        """), values)
    saved = next(row for row in active_contacts(connection, owner) if row["id"] == contact_id)
    return contact_response(saved, qualification(connection)), current is None


def invalidate_destination(connection: Connection, owner: UUID, contact_id: UUID, version: UUID,
                           *, previous_version: UUID | None = None) -> bool:
    # Retain the identifier and invalidation version so delayed writes cannot register it again.
    removed = connection.execute(text("""
        UPDATE rafiq_fixture.emergency_contacts AS contact
        SET position = NULL, name = NULL, email = NULL, whatsapp_number = NULL,
            destination_version = :version
        FROM rafiq_fixture.emergency_contacts AS previous
        WHERE contact.id = :id AND contact.driver_id = :owner AND previous.id = contact.id
            AND ((CAST(:previous_version AS uuid) IS NULL AND previous.position IS NOT NULL)
                OR previous.destination_version = CAST(:previous_version AS uuid))
        RETURNING previous.position
    """), {"owner": owner, "id": contact_id, "version": version, "previous_version": previous_version}).one_or_none()
    if removed is None:
        return False
    if removed.position is not None:
        connection.execute(text("""
            UPDATE rafiq_fixture.emergency_contacts SET position = position - 1
            WHERE driver_id = :owner AND position > :position
        """), {"owner": owner, "position": removed.position})
    return True


def remove_contact(connection: Connection, owner: UUID, contact_id: UUID) -> None:
    if not invalidate_destination(connection, owner, contact_id, uuid4()):
        raise ContactUnavailable


def reorder_contacts(connection: Connection, owner: UUID, order: OrderContacts) -> EmergencySettings:
    current = [row["id"] for row in active_contacts(connection, owner)]
    if len(order.contactIds) != len(current) or set(order.contactIds) != set(current):
        raise StaleContactOrder
    if order.contactIds != current:
        connection.execute(text("""
            UPDATE rafiq_fixture.emergency_contacts SET position = :position
            WHERE driver_id = :owner AND id = :id AND position IS NOT NULL
        """), [{"owner": owner, "id": contact_id, "position": index}
               for index, contact_id in enumerate(order.contactIds, 1)])
    return emergency_settings(connection, owner)


def set_location_consent(connection: Connection, owner: UUID, consent: LocationConsent) -> LocationConsent:
    connection.execute(text("""
        UPDATE rafiq_fixture.driver_accounts SET share_precise_location = :sharing
        WHERE id = :owner AND share_precise_location IS DISTINCT FROM :sharing
    """), {"owner": owner, "sharing": consent.sharePreciseLocation})
    return consent
